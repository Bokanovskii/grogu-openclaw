import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build, version as compilerVersion } from "esbuild";

const root = fileURLToPath(new URL("../../", import.meta.url));
const outDir = path.join(root, "dist", "protected-startup-plugins");
const sourceCommit = process.argv[2];
if (process.argv.length !== 3 || !sourceCommit || !/^[a-f0-9]{40}$/u.test(sourceCommit)) {
  throw new Error("Pass the complete reviewed release source commit to build-startup-plugins.");
}

const packages = [
  "attachment-tools",
  "automations-chat",
  "alcove-browser",
  "files",
  "script-tools",
];
const allowedImports = new Set([
  "@openclaw/gateway-protocol/protected",
  "openclaw/plugin-sdk/plugin-entry",
  "openclaw/plugin-sdk/security-runtime",
  "openclaw/plugin-sdk/tool-results",
  "typebox",
  "typebox/value",
]);
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const inputNames = new Set([
  "grogu/protected/build-startup-plugins.mjs",
  "package.json",
  "pnpm-lock.yaml",
  "tsconfig.json",
]);
const artifacts = [];
for (const name of packages) {
  const packageDir = `grogu/protected/${name}`;
  inputNames.add(`${packageDir}/openclaw.plugin.json`);
  const filename = `${name}.mjs`;
  const source = `${packageDir}/index.ts`;
  const result = await build({
    absWorkingDir: root,
    entryPoints: [source],
    outfile: path.join(outDir, filename),
    bundle: true,
    packages: "external",
    external: [...allowedImports],
    platform: "node",
    target: "node26",
    format: "esm",
    charset: "ascii",
    legalComments: "none",
    metafile: true,
    write: false,
  });
  const [output] = result.outputFiles;
  const [metadata] = Object.values(result.metafile.outputs);
  if (
    !output ||
    result.outputFiles.length !== 1 ||
    output.contents.length > 512 * 1024 ||
    !metadata ||
    metadata.exports.length !== 1 ||
    metadata.exports[0] !== "default" ||
    metadata.imports.some((entry) => !entry.external || !allowedImports.has(entry.path))
  ) {
    throw new Error(`Protected startup plugin ${name} has unexpected output or imports.`);
  }
  for (const input of Object.keys(result.metafile.inputs)) {
    if (!input.startsWith(`${packageDir}/`)) {
      throw new Error(`Protected startup plugin ${name} bundles an input outside its package.`);
    }
    inputNames.add(input);
  }
  artifacts.push({
    filename,
    source,
    bytes: output.contents.length,
    sha256: sha256(output.contents),
    contents: output.contents,
  });
}
const inputs = await Promise.all(
  [...inputNames].toSorted().map(async (name) => ({
    path: name,
    sha256: sha256(await readFile(path.join(root, name))),
  })),
);
const manifest = {
  version: 1,
  sourceCommit,
  compilerVersion,
  nodeVersion: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  inputs,
  artifacts: artifacts.map(({ contents: _contents, ...facts }) => facts),
};
await mkdir(outDir, { recursive: true });
for (const artifact of artifacts) {
  await writeFile(path.join(outDir, artifact.filename), artifact.contents);
}
const manifestBytes = Buffer.from(`${JSON.stringify(manifest)}\n`);
await writeFile(path.join(outDir, "manifest.json"), manifestBytes);
console.log(JSON.stringify({ artifacts: artifacts.length, manifestSha256: sha256(manifestBytes) }));
