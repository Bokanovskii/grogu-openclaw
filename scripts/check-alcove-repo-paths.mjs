import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { parse as parseSource } from "@babel/parser";
import { parse } from "yaml";
import { PUBLIC_SURFACE_SOURCE_EXTENSIONS } from "../src/plugins/package-entrypoints.ts";

const read = (file) => readFileSync(file, "utf8");
const missing = new Set();
const sourcePath =
  /(?<![\w/.*?${}-])(?:(?:\.\/)?(?:\.github|apps|config|docs|extensions|grogu|packages|qa|scripts|security|src|test|ui)\/[\w./-]+|\.\/[\w.-]+)\.(?:[cm]?[jt]sx?|jsonc?|mdx?|py|sh|ya?ml|toml|txt|css|html)(?![\w/.*?${}-])/gu;
const scriptPath =
  /(?<![\w/.*?${}-])(?:[\w.-]+\/)*[\w.-]+\.(?:[cm]?[jt]sx?|py|sh)(?![\w/.*?${}-])/gu;
const bundledLoadName = /^(?:tryLoad|load)(?:Activated)?BundledPlugin/u;
const bundledLoadSource =
  /\b(?:artifactBasename|artifactCandidates|trackedPluginId|(?:tryLoad|load)(?:Activated)?BundledPlugin\w*)\b/u;
const deferredBundledLoads = new Map([
  ["src/gateway/github-public-api.ts: extensions/github/api.js", "Gateway server"],
  [
    "src/plugin-sdk/browser-maintenance.ts: extensions/browser/browser-maintenance.js",
    "Browser lifecycle cleanup",
  ],
  ["src/worker/browser-runtime.ts: extensions/browser/runtime-api.js", "Gateway server"],
]);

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

function checkBundledPluginLoads() {
  const pending = new Map(deferredBundledLoads);
  const report = (path) => {
    if (deferredBundledLoads.has(path)) {
      pending.delete(path);
    } else {
      missing.add(path);
    }
  };
  const paths = execFileSync(
    "git",
    ["ls-files", "-z", "--", "extensions", "grogu", "packages", "src"],
    { encoding: "utf8", maxBuffer: 8 * 1024 * 1024 },
  ).split("\0");
  const tracked = new Set(paths);
  const exists = (path) => tracked.has(path) && existsSync(path);
  const directoriesById = new Map();
  for (const manifest of paths.filter((path) =>
    /^extensions\/[^/]+\/openclaw\.plugin\.json$/u.test(path),
  )) {
    if (exists(manifest)) {
      directoriesById.set(JSON.parse(read(manifest)).id, manifest.split("/")[1]);
    }
  }
  for (const file of paths) {
    if (
      !/\.[cm]?[jt]sx?$/u.test(file) ||
      /(?:\.(?:test|bench|spec)\b|\/(?:test|tests|fixtures|test-support|test-helpers|test-utils)\/)/u.test(
        file,
      ) ||
      !exists(file)
    ) {
      continue;
    }
    const text = read(file);
    if (!bundledLoadSource.test(text)) {
      continue;
    }
    const { program } = parseSource(text, {
      sourceType: "unambiguous",
      plugins: [
        ...(/\.[cm]?tsx?$/u.test(file) ? ["typescript"] : []),
        ...(/[jt]sx$/u.test(file) ? ["jsx"] : []),
      ],
    });
    const visit = (node, parent) => {
      if (node.type === "ObjectExpression") {
        const fields = new Map(
          node.properties
            .filter((property) => property.type === "ObjectProperty" && !property.computed)
            .map(({ key, value }) => [key.name ?? key.value, value]),
        );
        const literal = (field) =>
          fields.get(field)?.type === "StringLiteral" ? fields.get(field).value : undefined;
        const dirName = literal("dirName");
        const basename = literal("artifactBasename");
        const candidates = fields.get("artifactCandidates");
        const artifacts = basename
          ? [basename]
          : candidates?.type === "ArrayExpression" &&
              candidates.elements.every((item) => item?.type === "StringLiteral")
            ? candidates.elements.map(({ value }) => value)
            : [];
        const callee = parent?.type === "CallExpression" ? parent.callee : undefined;
        const loadName =
          callee?.type === "Identifier"
            ? callee.name
            : callee?.type === "MemberExpression" && !callee.computed
              ? callee.property.name
              : undefined;
        const isBundledLoad = bundledLoadName.test(loadName ?? "");
        const pluginId =
          literal("trackedPluginId") ??
          (isBundledLoad && !fields.has("pluginRoot") ? literal("pluginId") : undefined);
        const dir = dirName ?? directoriesById.get(pluginId);
        if (
          dir &&
          (isBundledLoad || artifacts.length > 0) &&
          (!exists(`extensions/${dir}/openclaw.plugin.json`) ||
            (artifacts.length > 0 &&
              !artifacts.some((artifact) =>
                PUBLIC_SURFACE_SOURCE_EXTENSIONS.some((ext) =>
                  exists(
                    `extensions/${dir}/${artifact.replace(/^\.\//u, "").replace(/\.js$/u, "")}${ext}`,
                  ),
                ),
              )))
        ) {
          report(
            `${file}: extensions/${dir}${artifacts.length > 0 ? `/${artifacts.join(" or ")}` : ""}`,
          );
        } else if (pluginId && !directoriesById.has(pluginId)) {
          report(`${file}: bundled plugin ID ${pluginId}`);
        }
      }
      for (const child of Object.values(node)) {
        if (Array.isArray(child)) {
          for (const element of child) {
            if (element?.type) {
              visit(element, node);
            }
          }
        } else if (child?.type) {
          visit(child, node);
        }
      }
    };
    visit(program);
  }
  for (const [path, owner] of pending) {
    missing.add(`${path} (remove stale ${owner} exception)`);
  }
}

for (const [name, command] of Object.entries(JSON.parse(read("package.json")).scripts)) {
  checkSourcePaths(`package.json#${name}`, command);
}
for (const root of ["packages", "extensions"]) {
  for (const dir of readdirSync(root, { withFileTypes: true })) {
    if (!dir.isDirectory()) {
      continue;
    }
    const packageDir = join(root, dir.name);
    const file = join(packageDir, "package.json");
    if (!existsSync(file)) {
      continue;
    }
    const pkg = JSON.parse(read(file));
    for (const [name, command] of [
      ...Object.entries(pkg.scripts ?? {}),
      ...Object.entries(pkg.openclaw?.assetScripts ?? {}),
    ]) {
      if (typeof command !== "string") {
        continue;
      }
      let cwd = packageDir;
      for (const step of command.split("&&")) {
        const cd = /^cd\s+([\w./-]+)$/u.exec(step.trim());
        if (cd) {
          cwd = join(cwd, cd[1]);
          continue;
        }
        for (const [path] of step.matchAll(scriptPath)) {
          checkPath(`${file}#${name}`, join(cwd, path));
        }
      }
    }
  }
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
checkBundledPluginLoads();
if (missing.size > 0) {
  console.error(`Missing repository paths:\n${[...missing].toSorted().join("\n")}`);
  process.exitCode = 1;
}
