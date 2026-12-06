import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { registerHooks } from "node:module";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { inflateRawSync } from "node:zlib";

const hexDigest = /^[a-f0-9]{64}$/u;
const maximumImageBytes = 256 * 1024 * 1024;
const maximumRecordBytes = 4 * 1024 * 1024;
const maximumManifestBytes = 4 * 1024 * 1024;
class InvalidRuntimeSourceArtifact extends Error {}

/** @param {string} relative */
export function protectedRuntimeSourceFile(relative) {
  return (
    /^(?:src|packages|extensions|grogu)\/(?:[\w.-]+\/)*[\w.-]+\.(?:ts|mts)$/u.test(relative) &&
    !relative.split("/").some((part) => part === ".." || part === "." || part === "node_modules") &&
    !/\.d\.[m]?ts$/u.test(relative)
  );
}

/** @param {string} file @param {number} limit */
function openRegular(file, limit) {
  const descriptor = openSync(
    file,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const metadata = fstatSync(descriptor);
    if (!metadata.isFile() || metadata.nlink !== 1 || metadata.size <= 0 || metadata.size > limit) {
      throw new InvalidRuntimeSourceArtifact("Invalid protected runtime source artifact.");
    }
    return { descriptor, size: metadata.size };
  } catch (error) {
    closeSync(descriptor);
    throw error;
  }
}

/** @param {string} file */
function readJson(file) {
  return JSON.parse(readRegular(file, maximumManifestBytes).toString("utf8"));
}

/** @param {string} file @param {number} limit */
function readRegular(file, limit) {
  const { descriptor, size } = openRegular(file, limit);
  try {
    const bytes = Buffer.allocUnsafe(size);
    if (readSync(descriptor, bytes, 0, size, 0) !== size) {
      throw new InvalidRuntimeSourceArtifact("Protected runtime source input is incomplete.");
    }
    return bytes;
  } finally {
    closeSync(descriptor);
  }
}

/** @param {string} serviceRoot */
export function installProtectedRuntimeSourceArchive(serviceRoot) {
  const root = path.join(serviceRoot, "dist", "protected-runtime-source");
  let manifest;
  let image;
  try {
    manifest = readJson(path.join(root, "manifest.json"));
    const release = readJson(path.join(serviceRoot, "grogu-release.json"));
    if (
      release?.kind !== "backend" ||
      typeof release.sourceCommit !== "string" ||
      !/^[a-f0-9]{40}$/u.test(release.sourceCommit) ||
      manifest?.version !== 1 ||
      release.sourceCommit !== manifest.sourceCommit ||
      manifest.nodeVersion !== process.versions.node ||
      manifest.platform !== process.platform ||
      manifest.arch !== process.arch ||
      !manifest.files ||
      typeof manifest.files !== "object" ||
      Array.isArray(manifest.files) ||
      !Object.hasOwn(manifest.files, "grogu/protected/main.ts") ||
      !["package.json", "pnpm-lock.yaml", "tsconfig.json"].every((file) => {
        const digest = manifest.inputs?.[file];
        return (
          typeof digest === "string" &&
          digest ===
            createHash("sha256")
              .update(readRegular(path.join(serviceRoot, file), 16 * 1024 * 1024))
              .digest("hex")
        );
      })
    ) {
      throw new Error("Protected runtime source manifest does not match the backend release.");
    }
    image = openRegular(path.join(root, "source.bin"), maximumImageBytes);
    if (image.size !== manifest.bytes) {
      closeSync(image.descriptor);
      throw new Error("Protected runtime source image is incomplete.");
    }
  } catch (error) {
    if (error?.code !== "ENOENT") {
      process.stderr.write("Compiled protected runtime source unavailable; using tsx.\n");
    }
    return;
  }
  const { descriptor, size } = image;
  const rootUrl = pathToFileURL(path.resolve(serviceRoot) + path.sep).href;
  const entries = new Map(Object.entries(manifest.files));
  let misses = 0;
  const hook = registerHooks({
    load(url, context, next) {
      if (!url.startsWith(rootUrl) || context.format?.startsWith("commonjs")) {
        return next(url, context);
      }
      const filename = fileURLToPath(url);
      const relative = path.relative(serviceRoot, filename).split(path.sep).join("/");
      const entry = entries.get(relative);
      if (!entry || !protectedRuntimeSourceFile(relative)) {
        return next(url, context);
      }
      if (Array.isArray(entry) && entry.length === 4) {
        const [offset, length, sha256, sourceDigest] = entry;
        if (
          Number.isSafeInteger(offset) &&
          offset >= 0 &&
          Number.isSafeInteger(length) &&
          length > 0 &&
          length <= maximumRecordBytes &&
          offset <= size - length &&
          typeof sha256 === "string" &&
          hexDigest.test(sha256) &&
          typeof sourceDigest === "string"
        ) {
          const bytes = Buffer.allocUnsafe(length);
          try {
            if (
              readSync(descriptor, bytes, 0, length, offset) === length &&
              createHash("sha256").update(bytes).digest("hex") === sha256 &&
              createHash("sha256")
                .update(readRegular(filename, maximumRecordBytes))
                .digest("hex") === sourceDigest
            ) {
              return {
                format: "module",
                source: inflateRawSync(bytes, { maxOutputLength: maximumRecordBytes }),
                shortCircuit: true,
              };
            }
          } catch (error) {
            if (
              !(error instanceof InvalidRuntimeSourceArtifact) &&
              ![
                "EIO",
                "ENOENT",
                "ENOTDIR",
                "ELOOP",
                "EACCES",
                "EPERM",
                "Z_DATA_ERROR",
                "Z_BUF_ERROR",
                "ERR_BUFFER_TOO_LARGE",
              ].includes(error?.code)
            ) {
              throw error;
            }
          }
        }
      }
      if (misses++ === 0) {
        process.stderr.write(
          "Compiled protected runtime source did not match; using tsx for affected modules.\n",
        );
      }
      return next(url, context);
    },
  });
  process.once("exit", () => {
    hook.deregister();
    closeSync(descriptor);
  });
  return entries.size;
}
