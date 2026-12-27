import { existsSync, readFileSync, readdirSync } from "node:fs";
import { parse } from "yaml";

const read = (file) => readFileSync(file, "utf8");
const missing = new Set();
const sourcePath =
  /(?<![\w/.*?${}-])(?:(?:\.\/)?(?:\.github|apps|config|docs|extensions|grogu|packages|qa|scripts|security|src|test|ui)\/[\w./-]+|\.\/[\w.-]+)\.(?:[cm]?[jt]sx?|jsonc?|mdx?|py|sh|ya?ml|toml|txt|css|html)(?![\w/.*?${}-])/gu;

function checkPath(owner, path) {
  if (!existsSync(path)) {
    missing.add(`${owner}: ${path}`);
  }
}

function checkSourcePaths(owner, text, checkLocalFiles = true) {
  for (const [path] of text.matchAll(sourcePath)) {
    if (checkLocalFiles || !/^\.[/][^/]+$/u.test(path)) {
      checkPath(owner, path);
    }
  }
}

function withoutLineComments(text, marker) {
  return text
    .split("\n")
    .filter((line) => !line.trimStart().startsWith(marker))
    .join("\n");
}

function checkSteps(owner, steps = []) {
  for (const step of steps) {
    if (typeof step.run === "string") {
      checkSourcePaths(owner, withoutLineComments(step.run, "#").replace(/\$\{\{[^]*?\}\}/gu, ""));
    }
    if (typeof step.uses === "string" && step.uses.startsWith("./")) {
      checkPath(owner, step.uses);
    }
  }
}

for (const [name, command] of Object.entries(JSON.parse(read("package.json")).scripts)) {
  checkSourcePaths(`package.json#${name}`, command);
}
for (const name of readdirSync(".github/workflows").filter((file) => /\.ya?ml$/u.test(file))) {
  const file = `.github/workflows/${name}`;
  for (const job of Object.values(parse(read(file)).jobs ?? {})) {
    checkSteps(file, [job, ...(job.steps ?? [])]);
  }
}
for (const file of [
  "config/knip.config.ts",
  "scripts/lib/ci-policy-test-watch.mts",
  "scripts/lib/ci-proof-test-inventory.mts",
]) {
  if (existsSync(file)) {
    const text = read(file);
    // Knip workspace entrypoints are relative to their own package, not the checkout.
    const catalog = file === "config/knip.config.ts" ? text.split("\n  workspaces: {", 1)[0] : text;
    checkSourcePaths(file, withoutLineComments(catalog, "//"), false);
  }
}
if (missing.size > 0) {
  console.error(`Missing repository paths:\n${[...missing].toSorted().join("\n")}`);
  process.exitCode = 1;
}
