import path from "node:path";
import { fileURLToPath } from "node:url";
import { registerToolingTsx } from "./lib/tsx-cli-shim.mjs";

// fork() inherits execArgv but can change cwd. Keep our root-script preload
// resolvable there without rewriting unrelated flags or other preloads.
const preload = "./scripts/tsx.mjs";
for (const [index, arg] of process.execArgv.entries()) {
  if (arg === preload && process.execArgv[index - 1] === "--import") {
    process.execArgv[index] = import.meta.url;
  } else if (arg === `--import=${preload}`) {
    process.execArgv[index] = `--import=${import.meta.url}`;
  }
}

await registerToolingTsx();

if (process.env.OPENCLAW_PROTECTED_RELEASE_ENTRY === "1" && process.argv[1]) {
  const serviceRoot = fileURLToPath(new URL("..", import.meta.url));
  // The runtime entry is a CLI argument, not an input of this preload.
  if (path.resolve(process.argv[1]) === path.join(serviceRoot, "grogu", "protected", "main.ts")) {
    const { installProtectedRuntimeSourceArchive } =
      await import("../grogu/protected/runtime-source-archive.mjs");
    const entries = installProtectedRuntimeSourceArchive(serviceRoot);
    if (entries) {
      process.stderr.write(`Compiled protected runtime source ready: ${entries} entries.\n`);
    }
  }
}
