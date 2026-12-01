import { execFile } from "node:child_process";
import { lstat, mkdir, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { promisify } from "node:util";
import { z } from "zod";
import {
  createPrivateArtifactDirectory,
  sha256File,
  callNative,
  listNativeJobs,
  runNative,
  writePrivateReceipt,
  type OperatorProfile,
} from "./operator.js";
import { relinkGroguPluginHost } from "./plugins.js";

const execute = promisify(execFile);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const commit = z.string().regex(/^[a-f0-9]{40}$/);
const manifestSchema = z
  .object({
    schemaVersion: z.literal(1),
    sourceCommit: commit,
    upstreamCommit: commit,
    packageVersion: z.string().min(1),
    node: z.string().min(1),
    pnpm: z.string().min(1),
    platform: z.enum(["darwin", "linux"]),
    arch: z.enum(["arm64", "x64"]),
    stateSchemaVersion: z.number().int().nonnegative(),
    agentSchemaVersion: z.number().int().nonnegative(),
    updateAdmissionProtocol: z.number().int().nonnegative(),
    filename: z.string().regex(/^[a-zA-Z0-9._-]+\.tgz$/),
    sha256: digest,
    rollbackCertified: z.literal(false),
  })
  .strict();

const packageMetadataSchema = z
  .object({
    version: z.string(),
    packageManager: z.string().regex(/^pnpm@[0-9.]+\+/),
    openclaw: z
      .object({
        updateAdmissionProtocol: z.number().int().nonnegative(),
        schemaVersions: z
          .object({
            state: z.number().int().nonnegative(),
            agent: z.number().int().nonnegative(),
          })
          .passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

export function parsePackageMetadata(value: unknown) {
  const metadata = packageMetadataSchema.parse(value);
  return {
    version: metadata.version,
    packageManager: metadata.packageManager,
    stateSchemaVersion: metadata.openclaw.schemaVersions.state,
    agentSchemaVersion: metadata.openclaw.schemaVersions.agent,
    updateAdmissionProtocol: metadata.openclaw.updateAdmissionProtocol,
  };
}

export function createToolchainEnvironment(
  nodePath: string,
  pnpmPath: string,
  environment: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return {
    ...environment,
    PATH: [path.dirname(nodePath), path.dirname(pnpmPath), environment.PATH]
      .filter((entry): entry is string => Boolean(entry))
      .join(path.delimiter),
  };
}

export async function resolveToolchainPnpm(nodePath: string, environment: NodeJS.ProcessEnv) {
  const selectionEnvironment: NodeJS.ProcessEnv = {
    ...environment,
    PATH: [path.dirname(nodePath), environment.PATH]
      .filter((entry): entry is string => Boolean(entry))
      .join(path.delimiter),
  };
  const { stdout } = await execute("which", ["pnpm"], { env: selectionEnvironment });
  const pnpmPath = stdout.trim();
  return {
    pnpmPath,
    environment: createToolchainEnvironment(nodePath, pnpmPath, environment),
  };
}

export function admitReleaseManifest(
  value: unknown,
  target: {
    platform: string;
    arch: string;
    node: string;
  },
) {
  const manifest = manifestSchema.parse(value);
  if (
    manifest.platform !== target.platform ||
    manifest.arch !== target.arch ||
    manifest.node !== target.node
  ) {
    throw new Error("Release platform, architecture and pinned Node must match the target host");
  }
  return manifest;
}

async function git(source: string, args: string[]) {
  const { stdout } = await execute("git", args, { cwd: source, maxBuffer: 2 * 1024 * 1024 });
  return stdout.trim();
}

function contains(parent: string, child: string) {
  const relative = path.relative(parent, child);
  return (
    relative === "" ||
    (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative))
  );
}

export async function buildRelease(profile: OperatorProfile, source: string) {
  if (
    !path.isAbsolute(source) ||
    (await git(source, ["rev-parse", "--show-toplevel"])) !== source
  ) {
    throw new Error("Release builds require an explicit absolute Git worktree root");
  }
  if (
    [
      profile.stateDir,
      profile.configFile,
      profile.oauthDir,
      profile.recoveryDir,
      profile.releasesDir,
      profile.profileFile,
      profile.runtime.cli,
    ].some((target) => contains(source, target))
  ) {
    throw new Error(
      "Build source must be isolated from live runtime, private configuration, state and artifacts",
    );
  }
  const sourceCommit = commit.parse(await git(source, ["rev-parse", "HEAD"]));
  if (await git(source, ["status", "--porcelain", "--untracked-files=all"])) {
    throw new Error("Commit and review source changes before building an immutable release");
  }
  const packageMetadata = parsePackageMetadata(
    JSON.parse(await readFile(path.join(source, "package.json"), "utf8")),
  );
  const toolchain = z
    .object({ node: z.string(), pnpm: z.string() })
    .strict()
    .parse(JSON.parse(await readFile(path.join(source, "grogu/toolchain.json"), "utf8")));
  const { pnpmPath: packageManagerPath, environment: buildEnvironment } =
    await resolveToolchainPnpm(process.execPath, process.env);
  const releaseEnvironment: NodeJS.ProcessEnv = { ...buildEnvironment, NO_COLOR: "1" };
  delete releaseEnvironment.GROGU_PROFILE_FILE;
  const { stdout: pnpmVersion } = await execute(packageManagerPath, ["--version"], {
    cwd: source,
    env: releaseEnvironment,
  });
  if (
    process.versions.node !== toolchain.node ||
    pnpmVersion.trim() !== toolchain.pnpm ||
    !packageMetadata.packageManager.startsWith(`pnpm@${toolchain.pnpm}+`)
  ) {
    throw new Error("Install the committed Node and pnpm toolchain before building");
  }
  const upstream = z
    .object({ commit })
    .parse(JSON.parse(await readFile(path.join(source, "grogu/upstream.json"), "utf8")));
  await git(source, ["merge-base", "--is-ancestor", upstream.commit, sourceCommit]);
  const directory = await createPrivateArtifactDirectory(profile.releasesDir);
  const filename = `openclaw-${sourceCommit}-${process.platform}-${process.arch}.tgz`;
  let output: { stdout: string; stderr: string };
  try {
    output = await execute(
      process.execPath,
      [
        "scripts/package-openclaw-for-docker.mjs",
        "--source-dir",
        source,
        "--output-dir",
        directory,
        "--output-name",
        filename,
        "--allow-unreleased-changelog",
      ],
      {
        cwd: source,
        env: releaseEnvironment,
        timeout: 90 * 60_000,
        maxBuffer: 32 * 1024 * 1024,
        encoding: "utf8",
      },
    );
  } catch (error) {
    const failure = error as Error & { stdout?: string; stderr?: string };
    const diagnostics = await writePrivateReceipt(directory, "release-build-output.json", {
      stdout: failure.stdout,
      stderr: failure.stderr,
    });
    const receipt = await writePrivateReceipt(directory, "release-build-failed.json", {
      sourceCommit,
    });
    throw new Error(
      `Release build failed; candidate not admitted. Private diagnostics: ${diagnostics}. Receipt: ${receipt}`,
      {
        cause: error,
      },
    );
  }
  await writePrivateReceipt(directory, "release-build-output.json", output);
  for (const entry of ["grogu-maint.js", "model-request-telemetry-store.worker.js"]) {
    if (!(await stat(path.join(source, "dist", entry))).isFile()) {
      throw new Error(`Required downstream runtime entry is absent: ${entry}`);
    }
  }
  if (
    (await git(source, ["rev-parse", "HEAD"])) !== sourceCommit ||
    (await git(source, ["status", "--porcelain", "--untracked-files=all"]))
  ) {
    throw new Error("Source changed during packaging; release is not admitted");
  }
  const manifest = admitReleaseManifest(
    {
      schemaVersion: 1,
      sourceCommit,
      upstreamCommit: upstream.commit,
      packageVersion: packageMetadata.version,
      node: toolchain.node,
      pnpm: toolchain.pnpm,
      platform: process.platform,
      arch: process.arch,
      stateSchemaVersion: packageMetadata.stateSchemaVersion,
      agentSchemaVersion: packageMetadata.agentSchemaVersion,
      updateAdmissionProtocol: packageMetadata.updateAdmissionProtocol,
      filename,
      sha256: await sha256File(path.join(directory, filename)),
      rollbackCertified: false,
    },
    { platform: process.platform, arch: process.arch, node: process.versions.node },
  );
  const receipt = await writePrivateReceipt(directory, "release-manifest.json", manifest);
  return { directory, manifest: receipt, sha256: manifest.sha256, deployed: false };
}

export async function verifyRelease(profile: OperatorProfile, manifestFile: string) {
  if (!path.isAbsolute(manifestFile) || !contains(profile.releasesDir, manifestFile)) {
    throw new Error("Select an absolute manifest inside the private immutable releases directory");
  }
  const manifest = admitReleaseManifest(JSON.parse(await readFile(manifestFile, "utf8")), {
    platform: process.platform,
    arch: process.arch,
    node: process.versions.node,
  });
  if (
    (await sha256File(path.join(path.dirname(manifestFile), manifest.filename))) !== manifest.sha256
  ) {
    throw new Error("Release artifact digest differs from its committed-source manifest");
  }
  return {
    sourceCommit: manifest.sourceCommit,
    artifactVerified: true,
    rollbackCertified: false,
    deployed: false,
  };
}

const personalServiceSchema = z
  .object({
    service: z
      .object({
        loaded: z.literal(true),
        command: z.object({ programArguments: z.array(z.string()) }),
        runtime: z.object({ status: z.string() }).passthrough(),
      })
      .passthrough(),
  })
  .passthrough();

async function readPersonalLauncher(profile: OperatorProfile, launcher: string) {
  if (!path.isAbsolute(launcher) || !contains(profile.stateDir, launcher)) {
    throw new Error("The personal service launcher must be inside its configured state directory");
  }
  const identity = await lstat(launcher);
  if (
    !identity.isFile() ||
    identity.isSymbolicLink() ||
    identity.nlink !== 1 ||
    identity.uid !== process.getuid?.() ||
    (identity.mode & 0o077) !== 0
  ) {
    throw new Error("The personal launcher must be an owner-only regular file");
  }
  const text = await readFile(launcher, "utf8");
  const targets = [...text.matchAll(/\/[^\s'"]+\/openclaw\.mjs/g)];
  if (
    targets.length !== 1 ||
    !text.includes(profile.stateDir) ||
    !text.includes(profile.configFile) ||
    !text.includes(profile.runtime.node)
  ) {
    throw new Error("Personal launcher must pin exactly one CLI, Node, state and config target");
  }
  return { text, cli: targets[0]![0], mode: identity.mode & 0o777 };
}

function requireCompatibleRelease(
  previous: ReturnType<typeof parsePackageMetadata>,
  candidate: ReturnType<typeof parsePackageMetadata>,
) {
  for (const key of [
    "stateSchemaVersion",
    "agentSchemaVersion",
    "updateAdmissionProtocol",
  ] as const) {
    if (previous[key] !== candidate[key]) {
      throw new Error(
        `Personal release changes ${key}; a separately approved migration is required`,
      );
    }
  }
}

/** Dependencies are installed into this candidate, never into the serving package. */
export async function prepareRelease(profile: OperatorProfile, manifestFile: string) {
  await verifyRelease(profile, manifestFile);
  const directory = path.dirname(manifestFile);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, "utf8")));
  const prefix = path.join(directory, "runtime");
  await mkdir(prefix, { mode: 0o700 });
  const environment = createToolchainEnvironment(
    profile.runtime.node,
    profile.runtime.node,
    process.env,
  );
  for (const key of [
    "GROGU_PROFILE_FILE",
    "OPENCLAW_STATE_DIR",
    "OPENCLAW_CONFIG_PATH",
    "OPENCLAW_GATEWAY_URL",
    "OPENCLAW_OAUTH_DIR",
  ]) {
    delete environment[key];
  }
  await execute(
    profile.runtime.node,
    [
      path.resolve(path.dirname(profile.runtime.node), "../lib/node_modules/npm/bin/npm-cli.js"),
      "install",
      "--prefix",
      prefix,
      "--omit=dev",
      "--no-audit",
      "--no-fund",
      path.join(directory, manifest.filename),
    ],
    { env: environment, timeout: 30 * 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const root = path.join(prefix, "node_modules/openclaw");
  const metadata = parsePackageMetadata(
    JSON.parse(await readFile(path.join(root, "package.json"), "utf8")),
  );
  const build = z
    .object({ commit, buildId: z.string().min(1) })
    .passthrough()
    .parse(JSON.parse(await readFile(path.join(root, "dist/build-info.json"), "utf8")));
  if (
    build.commit !== manifest.sourceCommit ||
    metadata.version !== manifest.packageVersion ||
    metadata.stateSchemaVersion !== manifest.stateSchemaVersion ||
    metadata.agentSchemaVersion !== manifest.agentSchemaVersion ||
    metadata.updateAdmissionProtocol !== manifest.updateAdmissionProtocol
  ) {
    throw new Error("Installed candidate does not match the admitted release manifest");
  }
  for (const entry of [
    "openclaw.mjs",
    "dist/grogu-maint.js",
    "dist/model-request-telemetry-store.worker.js",
  ]) {
    if (!(await stat(path.join(root, entry))).isFile()) {
      throw new Error(`Personal candidate is incomplete: ${entry}`);
    }
  }
  await execute(profile.runtime.node, [path.join(root, "openclaw.mjs"), "--version"], {
    env: environment,
    timeout: 60_000,
    maxBuffer: 1024 * 1024,
  });
  await writePrivateReceipt(directory, "personal-release-prepared.json", {
    sourceCommit: manifest.sourceCommit,
    cli: path.join(root, "openclaw.mjs"),
    dependencyLockSha256: await sha256File(path.join(prefix, "package-lock.json")),
    buildId: build.buildId,
  });
  return { cli: path.join(root, "openclaw.mjs"), metadata, sourceCommit: manifest.sourceCommit };
}

/** The launcher is the selection owner; the native lifecycle remains the process owner. */
export async function activatePersonalRelease(
  profile: OperatorProfile,
  manifestFile: string,
  launcher: string,
  assertCurrent: () => void,
) {
  const { refreshGroguStorageCleanupRuntime } = await import("./storage.js");
  const previous = await readPersonalLauncher(profile, launcher);
  const directory = path.dirname(manifestFile);
  const manifest = manifestSchema.parse(JSON.parse(await readFile(manifestFile, "utf8")));
  await verifyRelease(profile, manifestFile);
  const candidateCli = path.join(directory, "runtime/node_modules/openclaw/openclaw.mjs");
  if (!/^[a-zA-Z0-9_./-]+$/.test(candidateCli)) {
    throw new Error("Personal release path must be representable by the installed shell launcher");
  }
  const previousProfile = { ...profile, runtime: { ...profile.runtime, cli: previous.cli } };
  const candidateProfile = { ...profile, runtime: { ...profile.runtime, cli: candidateCli } };
  const preparation = z
    .object({
      sourceCommit: commit,
      cli: z.string(),
      dependencyLockSha256: digest,
      buildId: z.string().min(1),
    })
    .strict()
    .parse(
      JSON.parse(await readFile(path.join(directory, "personal-release-prepared.json"), "utf8")),
    );
  if (
    preparation.sourceCommit !== manifest.sourceCommit ||
    preparation.cli !== candidateCli ||
    preparation.dependencyLockSha256 !==
      (await sha256File(path.join(directory, "runtime/package-lock.json")))
  ) {
    throw new Error("Personal dependency preparation changed; the serving release is unchanged");
  }
  const status = personalServiceSchema.parse(
    await runNative(previousProfile, ["gateway", "status", "--no-probe", "--json"], directory),
  );
  if (!status.service.command.programArguments.includes(launcher)) {
    throw new Error("The selected native service does not own the personal launcher");
  }
  const metadata = async (cli: string) =>
    parsePackageMetadata(
      JSON.parse(await readFile(path.join(path.dirname(cli), "package.json"), "utf8")),
    );
  requireCompatibleRelease(await metadata(previous.cli), await metadata(candidateCli));
  const verifyServing = async (
    selectedProfile: OperatorProfile,
    buildId?: string,
    requirePluginHostLinks = false,
  ) => {
    const health = z
      .object({ ok: z.literal(true) })
      .passthrough()
      .parse(await callNative(selectedProfile, "health", {}, directory));
    if (requirePluginHostLinks) {
      const { plugins } = z
        .object({
          plugins: z
            .object({
              unavailable: z
                .array(
                  z
                    .object({
                      id: z.string(),
                      diagnostic: z.object({ reason: z.string() }).passthrough().optional(),
                    })
                    .passthrough(),
                )
                .default([]),
            })
            .passthrough(),
        })
        .passthrough()
        .parse(health);
      const unlinked = plugins.unavailable.filter(
        (plugin) => plugin.diagnostic?.reason === "missing-openclaw-peer-link",
      );
      if (unlinked.length > 0) {
        throw new Error(
          `Plugins started without their OpenClaw host link: ${unlinked.map((plugin) => plugin.id).join(", ")}`,
        );
      }
    }
    if (buildId) {
      const serving = z
        .object({
          rpc: z
            .object({
              ok: z.literal(true),
              server: z.object({ buildId: z.literal(buildId) }).passthrough(),
            })
            .passthrough(),
        })
        .passthrough();
      serving.parse(
        await runNative(
          selectedProfile,
          ["gateway", "status", "--require-rpc", "--port", String(profile.gatewayPort), "--json"],
          directory,
        ),
      );
    }
    return health;
  };
  const readPins = async (expected: string) => {
    const current = await readPersonalLauncher(profile, launcher);
    assertCurrent();
    if (current.text !== expected) {
      throw new Error(
        "Personal launcher changed during release; no concurrent selection overwritten",
      );
    }
    const cliLauncher = path.join(path.dirname(launcher), "openclaw");
    const command = await readPersonalLauncher(profile, cliLauncher);
    if (command.cli !== current.cli) {
      throw new Error(
        "Personal command and service pins differ; reconcile the existing installation",
      );
    }
    const profileText = await readFile(profile.profileFile, "utf8");
    const document = z
      .object({
        operator: z
          .object({
            runtime: z
              .object({ node: z.literal(profile.runtime.node), cli: z.literal(current.cli) })
              .passthrough(),
          })
          .passthrough(),
      })
      .passthrough()
      .parse(JSON.parse(profileText));
    const profileIdentity = await lstat(profile.profileFile);
    if (
      !profileIdentity.isFile() ||
      profileIdentity.isSymbolicLink() ||
      profileIdentity.nlink !== 1 ||
      profileIdentity.uid !== process.getuid?.() ||
      (profileIdentity.mode & 0o077) !== 0
    ) {
      throw new Error("Private personal profile changed ownership during release");
    }
    return { current, cliLauncher, command, profileText, document };
  };
  const select = async (expected: string, target: string) => {
    const { current, cliLauncher, command, profileText, document } = await readPins(expected);
    const targetCli = [...target.matchAll(/\/[^\s'"]+\/openclaw\.mjs/g)][0]![0];
    document.operator.runtime.cli = targetCli;
    const selections = [
      { file: launcher, expected, target, mode: previous.mode },
      {
        file: cliLauncher,
        expected: command.text,
        target: command.text.replace(current.cli, targetCli),
        mode: command.mode,
      },
      {
        file: profile.profileFile,
        expected: profileText,
        target: `${JSON.stringify(document, null, 2)}\n`,
        mode: 0o600,
      },
    ];
    const publish = async (selection: (typeof selections)[number]) => {
      const temporary = `${selection.file}.release-${manifest.sourceCommit}`;
      await writeFile(temporary, selection.target, { mode: selection.mode, flag: "wx" });
      try {
        const currentText = await readFile(selection.file, "utf8");
        assertCurrent();
        if (currentText !== selection.expected) {
          throw new Error("Personal installation changed before selection; release is pending");
        }
        await rename(temporary, selection.file);
      } finally {
        await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") {
            throw error;
          }
        });
      }
    };
    const published: typeof selections = [];
    try {
      for (const selection of selections) {
        await publish(selection);
        published.push(selection);
      }
    } catch (error) {
      for (const selection of published.toReversed()) {
        await publish({ ...selection, expected: selection.target, target: selection.expected });
      }
      throw new Error("Personal code selection failed; prior pins restored without restart", {
        cause: error,
      });
    }
  };
  if (previous.cli === candidateCli) {
    await readPins(previous.text);
    await verifyServing(candidateProfile, preparation.buildId);
    await refreshGroguStorageCleanupRuntime(candidateProfile, directory);
    return {
      status: "already-current" as const,
      sourceCommit: manifest.sourceCommit,
      restarted: false,
    };
  }
  await verifyServing(previousProfile);
  const runningJobs = (await listNativeJobs(previousProfile, directory)).flatMap((job) =>
    job.state.runningAtMs === undefined ? [] : [{ id: job.id, runAtMs: job.state.runningAtMs }],
  );
  await writePrivateReceipt(directory, "personal-release-before.json", {
    sourceCommit: manifest.sourceCommit,
    previousCli: previous.cli,
    runningJobs,
  });
  const selectedText = previous.text.replace(previous.cli, candidateCli);
  const relinkPrevious = () => relinkGroguPluginHost(profile, path.dirname(previous.cli));
  try {
    await relinkGroguPluginHost(profile, path.dirname(candidateCli));
    await select(previous.text, selectedText);
  } catch (error) {
    await relinkPrevious();
    throw error;
  }
  try {
    // Old Gateways understand bounded aggregate waits, not user-only grace.
    // Bootstrap gives that old policy no meaningful automation drain window.
    const preparedPredecessor = contains(profile.releasesDir, previous.cli);
    assertCurrent();
    const result = await runNative(
      candidateProfile,
      [
        "gateway",
        "restart",
        "--preserve-definition",
        "--wait",
        preparedPredecessor ? "2m" : "1ms",
        "--readiness-timeout",
        "10m",
        "--json",
      ],
      directory,
    );
    assertCurrent();
    await verifyServing(candidateProfile, preparation.buildId, true);
    await refreshGroguStorageCleanupRuntime(candidateProfile, directory);
    const interruptedRuns: Array<{ jobId: string; runAtMs?: number; error: string }> = [];
    for (const job of runningJobs) {
      const history = z
        .object({
          entries: z.array(
            z
              .object({
                runAtMs: z.number().optional(),
                error: z.string().optional(),
              })
              .passthrough(),
          ),
        })
        .passthrough()
        .parse(
          await callNative(
            candidateProfile,
            "cron.runs",
            {
              id: job.id,
              limit: 200,
              query: "interrupted by gateway restart",
            },
            directory,
          ),
        );
      for (const entry of history.entries) {
        if (
          entry.error?.includes("interrupted by gateway restart") &&
          entry.runAtMs === job.runAtMs
        ) {
          interruptedRuns.push({ jobId: job.id, runAtMs: entry.runAtMs, error: entry.error });
        }
      }
    }
    await writePrivateReceipt(directory, "personal-release-complete.json", {
      sourceCommit: manifest.sourceCommit,
      previousCli: previous.cli,
      result,
      interruptedRuns,
    });
    return {
      status: "succeeded" as const,
      sourceCommit: manifest.sourceCommit,
      restarted: true,
      interruptedRuns,
      privateReceipts: directory,
    };
  } catch (error) {
    const observation = personalServiceSchema.parse(
      await runNative(candidateProfile, ["gateway", "status", "--no-probe", "--json"], directory),
    );
    assertCurrent();
    if (observation.service.runtime.status !== "stopped") {
      throw new Error(
        `Personal candidate remains selected while native startup/settlement continues; no extra restart issued. Inspect ${directory}`,
        { cause: error },
      );
    }
    await select(selectedText, previous.text);
    await relinkPrevious();
    await runNative(
      candidateProfile,
      [
        "gateway",
        "restart",
        "--wait",
        "1ms",
        "--preserve-definition",
        "--readiness-timeout",
        "10m",
        "--json",
      ],
      directory,
    );
    await verifyServing(previousProfile);
    await refreshGroguStorageCleanupRuntime(previousProfile, directory);
    await writePrivateReceipt(directory, "personal-release-recovered.json", {
      sourceCommit: manifest.sourceCommit,
      previousCli: previous.cli,
    });
    throw new Error(
      `Candidate failed; compatible previous personal code recovered. Receipts: ${directory}`,
      { cause: error },
    );
  }
}

export async function deployPersonalRelease(
  profile: OperatorProfile,
  source: string,
  launcher: string,
  assertCurrent: () => void,
) {
  if (
    !path.isAbsolute(source) ||
    (await git(source, ["rev-parse", "--show-toplevel"])) !== source ||
    (await git(source, ["status", "--porcelain", "--untracked-files=all"]))
  ) {
    throw new Error("Personal deployment requires an explicit clean committed source root");
  }
  const selected = await readPersonalLauncher(profile, launcher);
  const sourceCommit = commit.parse(await git(source, ["rev-parse", "HEAD"]));
  if (contains(profile.releasesDir, selected.cli)) {
    const installedManifest = path.resolve(
      path.dirname(selected.cli),
      "../../../release-manifest.json",
    );
    const installed = manifestSchema.parse(JSON.parse(await readFile(installedManifest, "utf8")));
    if (installed.sourceCommit === sourceCommit) {
      return activatePersonalRelease(profile, installedManifest, launcher, assertCurrent);
    }
  }
  const built = await buildRelease(profile, source);
  assertCurrent();
  await prepareRelease(profile, built.manifest);
  assertCurrent();
  return activatePersonalRelease(profile, built.manifest, launcher, assertCurrent);
}
