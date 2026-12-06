import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { createRequire, registerHooks } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import type { withReleaseCompiledPluginEntrypoints } from "../../src/plugins/release-compiled-entrypoints.js";

type Entries = Parameters<typeof withReleaseCompiledPluginEntrypoints>[0];
const releaseHash = /^[a-f0-9]{40}$/u;
const digest = /^[a-f0-9]{64}$/u;
const plugins = new Map([
  ["attachment-tools", "alcove-attachments"],
  ["automations-chat", "alcove-automations-chat"],
  ["alcove-browser", "alcove-browser"],
  ["files", "alcove-files"],
  ["script-tools", "alcove-scripts"],
]);
const hostImports = new Set([
  "@openclaw/gateway-protocol/protected",
  "openclaw/plugin-sdk/plugin-entry",
  "openclaw/plugin-sdk/security-runtime",
  "openclaw/plugin-sdk/tool-results",
  "typebox",
  "typebox/value",
]);
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const inputPath =
  /^(?:package\.json|pnpm-lock\.yaml|tsconfig\.json|grogu\/protected\/build-startup-plugins\.mjs|grogu\/protected\/(?:attachment-tools|automations-chat|alcove-browser|files|script-tools)\/[a-z][a-z0-9.-]*\.(?:ts|json))$/u;

async function readReleaseFile(file: string, maximumBytes: number): Promise<Buffer | undefined> {
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await handle.stat();
    if (!info.isFile() || info.nlink !== 1 || info.size === 0 || info.size > maximumBytes) {
      return;
    }
    const bytes = Buffer.alloc(info.size);
    const { bytesRead } = await handle.read(bytes);
    return bytesRead === info.size ? bytes : undefined;
  } finally {
    await handle.close();
  }
}

/** Match the packaged entries against the same backend release's source tree. */
export async function loadProtectedCompiledStartupPlugins(serviceRoot: string): Promise<Entries> {
  try {
    const releaseBytes = await readReleaseFile(
      path.join(serviceRoot, "grogu-release.json"),
      16_384,
    );
    const release: unknown = releaseBytes && JSON.parse(releaseBytes.toString());
    if (
      !isRecord(release) ||
      release.kind !== "backend" ||
      typeof release.sourceCommit !== "string" ||
      !releaseHash.test(release.sourceCommit)
    ) {
      return [];
    }
    const directory = path.join(serviceRoot, "dist", "protected-startup-plugins");
    const manifestBytes = await readReleaseFile(path.join(directory, "manifest.json"), 16_384);
    if (!manifestBytes) {
      return [];
    }
    const manifest: unknown = JSON.parse(manifestBytes.toString());
    if (
      !isRecord(manifest) ||
      manifest.version !== 1 ||
      manifest.sourceCommit !== release.sourceCommit ||
      manifest.nodeVersion !== process.versions.node ||
      manifest.platform !== process.platform ||
      manifest.arch !== process.arch ||
      !Array.isArray(manifest.inputs) ||
      manifest.inputs.length < 5 ||
      manifest.inputs.length > 64 ||
      !Array.isArray(manifest.artifacts) ||
      manifest.artifacts.length !== plugins.size
    ) {
      return [];
    }
    const inputNames = new Set<string>();
    for (const input of manifest.inputs) {
      if (
        !isRecord(input) ||
        typeof input.path !== "string" ||
        !inputPath.test(input.path) ||
        inputNames.has(input.path) ||
        typeof input.sha256 !== "string" ||
        !digest.test(input.sha256)
      ) {
        return [];
      }
      const sourceBytes = await readReleaseFile(
        path.join(serviceRoot, input.path),
        16 * 1024 * 1024,
      );
      if (!sourceBytes || sha256(sourceBytes) !== input.sha256) {
        return [];
      }
      inputNames.add(input.path);
    }
    if (
      ![
        "package.json",
        "pnpm-lock.yaml",
        "tsconfig.json",
        "grogu/protected/build-startup-plugins.mjs",
      ].every((file) => inputNames.has(file))
    ) {
      return [];
    }
    const require = createRequire(path.join(serviceRoot, "package.json"));
    const entries: Entries[number][] = [];
    const seen = new Set<string>();
    for (const artifact of manifest.artifacts) {
      if (!isRecord(artifact) || typeof artifact.filename !== "string") {
        return [];
      }
      const name = artifact.filename.replace(/\.mjs$/u, "");
      const pluginId = plugins.get(name);
      const source = `grogu/protected/${name}/index.ts`;
      if (
        !pluginId ||
        artifact.filename !== `${name}.mjs` ||
        artifact.source !== source ||
        !inputNames.has(source) ||
        !inputNames.has(`grogu/protected/${name}/openclaw.plugin.json`) ||
        seen.has(name)
      ) {
        return [];
      }
      seen.add(name);
      const file = path.join(directory, artifact.filename);
      const bytes = await readReleaseFile(file, 512 * 1024);
      if (!bytes || bytes.length !== artifact.bytes || sha256(bytes) !== artifact.sha256) {
        return [];
      }
      const original = path.join(serviceRoot, source);
      const entryUrl = pathToFileURL(file).href;
      const hostUrl = pathToFileURL(original).href;
      entries.push({
        pluginId,
        source: original,
        load() {
          const resolver = registerHooks({
            resolve(specifier, context, next) {
              if (context.parentURL !== entryUrl) {
                return next(specifier, context);
              }
              if (!hostImports.has(specifier)) {
                throw new Error("Compiled startup plugin requested an undeclared host import.");
              }
              return next(specifier, { ...context, parentURL: hostUrl });
            },
            load(url, context, next) {
              return url === entryUrl
                ? { format: "module", source: bytes, shortCircuit: true }
                : next(url, context);
            },
          });
          try {
            return require(file);
          } finally {
            resolver.deregister();
          }
        },
      });
    }
    return entries;
  } catch (error) {
    if (
      error instanceof SyntaxError ||
      (error instanceof Error &&
        "code" in error &&
        (error.code === "ENOENT" ||
          error.code === "ENOTDIR" ||
          error.code === "ELOOP" ||
          error.code === "EACCES" ||
          error.code === "EPERM"))
    ) {
      return [];
    }
    throw error;
  }
}
