import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { GUEST_BROWSER_MODULE_PATH } from "./guest-mcp.ts";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const artifact = path.join(".artifacts/member-runtime", GUEST_BROWSER_MODULE_PATH);
const outfile = path.join(root, artifact);
const result = await build({
  absWorkingDir: root,
  entryPoints: ["grogu/protected/browser/guest-runtime.ts"],
  outfile,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node26",
  minify: true,
  charset: "ascii",
  legalComments: "none",
  metafile: true,
  write: false,
});
const output = result.outputFiles[0];
if (!output || result.outputFiles.length !== 1 || output.contents.length > 65_536) {
  throw new Error("The guest browser must build to one artifact of at most 64 KiB.");
}
for (const built of Object.values(result.metafile.outputs)) {
  if (built.exports.length !== 1 || built.exports[0] !== "runGuestBrowserEpisode") {
    throw new Error("The guest browser artifact must export only runGuestBrowserEpisode.");
  }
  if (
    built.imports.some((dependency) => !dependency.external || !dependency.path.startsWith("node:"))
  ) {
    throw new Error("The guest browser artifact requires a dependency outside Node builtins.");
  }
}
if (Object.keys(result.metafile.inputs).some((input) => input.includes("node_modules/"))) {
  throw new Error("The guest browser artifact must not bundle an installed package.");
}
await mkdir(path.dirname(outfile), { recursive: true });
await writeFile(outfile, output.contents, { mode: 0o600 });
console.log(
  JSON.stringify({
    artifact,
    modulePath: GUEST_BROWSER_MODULE_PATH,
    bytes: output.contents.length,
    sha256: createHash("sha256").update(output.contents).digest("hex"),
  }),
);
