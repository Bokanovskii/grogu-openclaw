import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, open, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { deflateRawSync } from "node:zlib";
import { build, transform } from "esbuild";
import { protectedRuntimeSourceFile } from "./runtime-source-archive.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const out = path.join(root, "dist", "protected-runtime-source");
const [sourceCommit, metafileOut] = process.argv.slice(2);
if (process.argv.length > 4 || !sourceCommit || !/^[a-f0-9]{40}$/u.test(sourceCommit)) {
  throw new Error("Pass the full reviewed backend source commit to build-runtime-source.");
}
const git = (...args) =>
  execFileSync("git", args, { cwd: root, encoding: "utf8", maxBuffer: 8 * 1024 * 1024 });
if (
  git("rev-parse", "HEAD").trim() !== sourceCommit ||
  git("status", "--porcelain", "--untracked-files=no").trim()
) {
  throw new Error("Build the compiled runtime source from the clean reviewed backend commit.");
}

// Inspect the dependency graph but do not ship the bundle: native paths and
// module identity must remain identical to the source runtime.
const graph = await build({
  absWorkingDir: root,
  entryPoints: ["grogu/protected/main.ts"],
  bundle: true,
  packages: "external",
  platform: "node",
  target: "node26",
  format: "esm",
  metafile: true,
  logLevel: "error",
  write: false,
});
const tracked = new Set(
  git("ls-files", "-z", "--", "src", "packages", "extensions", "grogu").split("\0"),
);
const sources = Object.keys(graph.metafile.inputs)
  .filter((file) => protectedRuntimeSourceFile(file) && tracked.has(file))
  .toSorted();
const tsconfigRaw = await readFile(path.join(root, "tsconfig.json"), "utf8");
const inputs = {};
for (const file of ["package.json", "pnpm-lock.yaml", "tsconfig.json"]) {
  inputs[file] = createHash("sha256")
    .update(await readFile(path.join(root, file)))
    .digest("hex");
}
await mkdir(out, { recursive: true });
const image = await open(path.join(out, "source.bin"), "w");
const files = {};
let offset = 0;
try {
  for (let index = 0; index < sources.length; index += 64) {
    const batch = await Promise.all(
      sources.slice(index, index + 64).map(async (source) => {
        const code = await readFile(path.join(root, source), "utf8");
        const compiled = await transform(code, {
          loader: "ts",
          sourcefile: path.basename(source),
          sourcemap: "inline",
          sourcesContent: false,
          target: "node26",
          tsconfigRaw,
        });
        if (Buffer.byteLength(compiled.code) > 4 * 1024 * 1024) {
          throw new Error(`Compiled runtime source is too large: ${source}`);
        }
        return {
          source,
          sourceDigest: createHash("sha256").update(code).digest("hex"),
          bytes: deflateRawSync(compiled.code, { level: 1 }),
        };
      }),
    );
    for (const { source, sourceDigest, bytes } of batch) {
      const { bytesWritten } = await image.write(bytes, 0, bytes.length, offset);
      if (bytesWritten !== bytes.length) {
        throw new Error("Could not write the complete compiled runtime source image.");
      }
      files[source] = [
        offset,
        bytes.length,
        createHash("sha256").update(bytes).digest("hex"),
        sourceDigest,
      ];
      offset += bytes.length;
    }
  }
} finally {
  await image.close();
}
await writeFile(
  path.join(out, "manifest.json"),
  `${JSON.stringify({
    version: 1,
    sourceCommit,
    nodeVersion: process.versions.node,
    platform: process.platform,
    arch: process.arch,
    bytes: offset,
    inputs,
    files,
  })}\n`,
);
if (metafileOut) {
  await writeFile(metafileOut, `${JSON.stringify(graph.metafile)}\n`, { flag: "wx" });
}
console.log(JSON.stringify({ modules: sources.length, bytes: offset }));
