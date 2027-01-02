import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { build, type Metafile } from "esbuild";
import { memoryCpuProcessEntrypoints } from "../extensions/memory-core/src/memory/manager-cpu-entrypoints.js";
import { readTestSelectorImportNames } from "../scripts/lib/test-selector-source-facts.mts";
import { listVitestRuntimeConsumerFiles } from "../scripts/lib/vitest-build-prerequisites.mts";
import {
  getImportGraphAliases,
  resolveImportSpecifiers,
} from "../scripts/test-projects.test-support.mts";
import { readJsonFile } from "../scripts/test-report-utils.mts";
import { runtimeProcessEntrypoints } from "../src/infra/runtime-process-entrypoints.js";
import {
  recordShippedTestFile,
  type ShippedTestFileOutcome,
} from "./shipped-test-files-reporter.mts";

const sourceExtension = /\.[cm]?[jt]sx?$/u;
const testSuffix = /\.(?:test|spec)\.[cm]?[jt]sx?$/u;
const testSupport =
  /\.(?:test|spec)[.-]|\/(?:__tests__|fixtures|test-helpers|test-support|test-utils)\//u;
const testDirectories = /^(?:src|packages)\//u;
const separateTestLanes = /\.(?:e2e|live)[.-]/u;
const legacyGatewayFixtures =
  /^src\/gateway\/(?:server(?:-start|\.e2e-ws-harness)?|test-helpers(?:\.(?:e2e|server))?)\.[cm]?[jt]s$/u;
const fullRuntimeConsumers = new Set(listVitestRuntimeConsumerFiles());
const sourcedAppPackages = /^packages\/widget-host\/src\//u;
const maxBuffer = 32 * 1024 * 1024;
const commandOutput = (command: string, args: string[]) =>
  execFileSync(command, args, { encoding: "utf8", maxBuffer });

export function shippedTestOwner(
  file: string,
  readTest: (file: string) => string,
  shipped: ReadonlySet<string>,
  aliases: ReturnType<typeof getImportGraphAliases> = [],
  priority?: ReadonlySet<string>,
) {
  const suffix = testSuffix.exec(file);
  if (!suffix) {
    return undefined;
  }
  const extensions = [
    suffix[0].slice(suffix[0].lastIndexOf(".")),
    ".ts",
    ".mts",
    ".tsx",
    ".cts",
    ".js",
    ".mjs",
    ".cjs",
    ".jsx",
  ];
  let deferredOwner: string | undefined;
  for (let stem = file.slice(0, suffix.index); ; stem = stem.slice(0, stem.lastIndexOf("."))) {
    for (const extension of extensions) {
      const owner = stem + extension;
      if (shipped.has(owner)) {
        if (!priority || priority.has(owner)) {
          return owner;
        }
        deferredOwner ??= owner;
      }
    }
    if (stem.lastIndexOf(".") <= stem.lastIndexOf("/")) {
      break;
    }
  }
  for (const specifier of readTestSelectorImportNames(readTest(file)).keys()) {
    for (const owner of resolveImportSpecifiers(file, specifier, shipped, extensions, aliases)) {
      if (!priority || priority.has(owner)) {
        return owner;
      }
      deferredOwner ??= owner;
    }
  }
  return deferredOwner;
}

export function shippedTestRunner(file: string, imports: ReadonlyMap<string, string[]>) {
  if (
    fullRuntimeConsumers.has(file) ||
    separateTestLanes.test(file) ||
    [...imports.keys()].some(
      (specifier) =>
        specifier.startsWith(".") &&
        legacyGatewayFixtures.test(path.posix.join(path.posix.dirname(file), specifier)),
    )
  ) {
    return undefined;
  }
  return imports.has("node:test") && !imports.has("vitest") ? "node" : "vitest";
}

function loadEagerModules(
  inputs: Metafile["inputs"],
  roots: string[],
  loadProtectedImports = false,
) {
  const files = new Set(roots);
  for (const file of files) {
    const input = inputs[file];
    if (!input) {
      throw new Error(`Build graph is missing ${file}`);
    }
    for (const edge of input.imports) {
      if (
        !edge.external &&
        (edge.kind !== "dynamic-import" ||
          (loadProtectedImports && file.startsWith("grogu/protected/")))
      ) {
        files.add(edge.path);
      }
    }
  }
  return files;
}

async function getPrioritySources(metafile: string) {
  const listener: Metafile = JSON.parse(readFileSync(metafile, "utf8"));
  const sources = loadEagerModules(listener.inputs, ["grogu/protected/main.ts"], true);
  const entrypoints = new Map(
    Object.entries({ runtimeProcessEntrypoints, memoryCpuProcessEntrypoints }).flatMap(
      ([table, entries]) =>
        Object.entries(entries).map(([name, entry]) => [`${table}.${name}`, entry]),
    ),
  );
  const workers = new Set<string>();
  for (const file of sources) {
    // The distribution contains more workers than the protected request path launches.
    for (const [reference] of readFileSync(file, "utf8").matchAll(
      /\b(?:runtimeProcessEntrypoints|memoryCpuProcessEntrypoints)\.\w+/gu,
    )) {
      const entry = entrypoints.get(reference);
      if (entry) {
        workers.add(`dist/${entry.distWorkerPath}`);
      }
    }
  }
  if (!workers.size) {
    throw new Error("No worker launch sites were found in the priority listener graph.");
  }
  const compiled = await build({
    entryPoints: [...workers],
    bundle: true,
    packages: "external",
    platform: "node",
    target: "node26",
    format: "esm",
    metafile: true,
    write: false,
    outdir: "unused-analysis-output",
    logLevel: "error",
  });
  for (const file of loadEagerModules(compiled.metafile.inputs, [...workers])) {
    for (const [region] of readFileSync(file, "utf8").matchAll(/^\/\/#region .+$/gmu)) {
      sources.add(region.slice("//#region ".length).trim());
    }
  }
  return sources;
}

async function discoverTests(metafile: string) {
  const tracked = commandOutput("git", ["ls-files", "-z", "--", "src", "packages"])
    .split("\0")
    .filter(Boolean);
  const revision = commandOutput("git", ["rev-parse", "HEAD"]).trim();
  const manifest = readJsonFile("dist/protected-runtime-source/manifest.json");
  if (!isRecord(manifest) || manifest.sourceCommit !== revision || !isRecord(manifest.files)) {
    throw new Error("Build the protected listener source archive for this exact commit.");
  }
  const modules = commandOutput("rg", [
    "--no-filename",
    "^//#region ",
    "dist",
    "packages/gateway-protocol/dist",
    "--glob",
    "*.{mjs,js,cjs}",
  ])
    .trim()
    .split("\n")
    .map((line) => line.slice("//#region ".length).trim());
  const built = new Set([...Object.keys(manifest.files), ...modules]);
  const priority = await getPrioritySources(metafile);
  const appPackage = /^packages\/(?:gateway-protocol|widget-host)\/src\//u;
  for (const file of tracked) {
    if (appPackage.test(file)) {
      priority.add(file);
    }
  }
  const shipped = new Set(
    tracked.filter(
      (file) =>
        sourceExtension.test(file) &&
        !testSupport.test(file) &&
        (built.has(file) || sourcedAppPackages.test(file)),
    ),
  );
  const aliases = getImportGraphAliases(process.cwd());
  const selected = [];
  let deferred = 0;
  for (const file of tracked) {
    if (!testSuffix.test(file) || /\.live[.-]/u.test(file)) {
      continue;
    }
    const source = readFileSync(file, "utf8");
    const owner = shippedTestOwner(file, () => source, shipped, aliases, priority);
    if (!owner) {
      continue;
    }
    if (priority.has(owner) && shippedTestRunner(file, readTestSelectorImportNames(source))) {
      selected.push(file);
    } else {
      deferred++;
    }
  }
  console.error(
    `Priority shipped-module test files: ${selected.length}; other shipped-owner files: ${deferred}.`,
  );
  return selected.toSorted();
}

function runNodeTest(file: string, reportPath: string, errors: string[]) {
  const started = performance.now();
  const result = spawnSync(
    process.execPath,
    [
      "--experimental-test-module-mocks",
      "--import",
      "./scripts/tsx.mjs",
      "--test",
      "--test-reporter=tap",
      file,
    ],
    { encoding: "utf8", stdio: ["ignore", "pipe", "inherit"], maxBuffer },
  );
  process.stdout.write(result.stdout ?? "");
  if (result.error || result.signal || !/^# tests [1-9]\d*$/mu.test(result.stdout ?? "")) {
    errors.push(
      `Node did not report a nonempty suite for ${file} (${result.error?.message ?? result.signal ?? result.status}).`,
    );
    return;
  }
  recordShippedTestFile(
    reportPath,
    file,
    result.status !== 0 ? "failed" : "passed",
    performance.now() - started,
  );
}

function runVitestFiles(files: string[], reportPath: string, errors: string[]) {
  if (!files.length) {
    return;
  }
  const test = spawnSync(
    "pnpm",
    [
      "test",
      ...files,
      "--",
      "--reporter=default",
      "--reporter=./grogu/shipped-test-files-reporter.mts",
    ],
    {
      stdio: "inherit",
      env: {
        ...process.env,
        ALCOVE_SHIPPED_TEST_FILES_REPORT: reportPath,
        OPENCLAW_NODE_TEST_PLAN_CONTINUE_ON_FAILURE: "1",
      },
    },
  );
  if (test.error || test.status !== 0) {
    errors.push(
      `Vitest exited unsuccessfully (${test.error?.message ?? test.signal ?? test.status}).`,
    );
  }
}

function readFileOutcomes(reportPath: string, errors: string[]) {
  const outcomes = new Map<string, ShippedTestFileOutcome>();
  for (const line of readFileSync(reportPath, "utf8").split("\n")) {
    if (!line) {
      continue;
    }
    const [state, duration, file, ...extra] = line.split("\t");
    if (
      extra.length ||
      !file ||
      !duration ||
      !/^\d+$/u.test(duration) ||
      (state !== "passed" && state !== "failed" && state !== "skipped")
    ) {
      errors.push("Test runner wrote an invalid file outcome.");
      continue;
    }
    const previous = outcomes.get(file);
    if (!previous || state === "failed" || (state === "passed" && previous === "skipped")) {
      outcomes.set(file, state);
    }
  }
  return outcomes;
}

function runShard(inventoryPath: string, shard: number, shards: number, reportPath: string) {
  const text = readFileSync(inventoryPath, "utf8").trim();
  const inventory = text ? text.split("\n") : [];
  if (
    new Set(inventory).size !== inventory.length ||
    inventory.some((file) => !testDirectories.test(file) || !testSuffix.test(file))
  ) {
    throw new Error("The shipped test inventory contains invalid or duplicate paths.");
  }
  const files = inventory.filter((_, index) => index % shards === shard - 1);
  if (files.length === 0) {
    throw new Error("The shipped test shard is empty.");
  }
  const native: string[] = [];
  const vitest: string[] = [];
  for (const file of files) {
    const runner = shippedTestRunner(file, readTestSelectorImportNames(readFileSync(file, "utf8")));
    if (!runner) {
      throw new Error(`The shipped test inventory includes an ineligible suite: ${file}`);
    }
    (runner === "node" ? native : vitest).push(file);
  }
  const errors: string[] = [];
  writeFileSync(reportPath, "");
  runVitestFiles(vitest, reportPath, errors);
  for (const file of native) {
    runNodeTest(file, reportPath, errors);
  }
  const outcomes = readFileOutcomes(reportPath, errors);
  const failed = files.filter((file) => outcomes.get(file) === "failed");
  const skipped = files.filter((file) => outcomes.get(file) === "skipped");
  const missing = files.filter((file) => !outcomes.has(file));
  const expected = new Set(files);
  const extra = [...outcomes.keys()].filter((file) => !expected.has(file)).toSorted();
  const details = [
    `Shipped-module tests ${shard}/${shards}: ${files.length - missing.length}/${files.length} files reported (${inventory.length} selected across all shards).`,
    `${failed.length} failed, ${skipped.length} skipped, ${missing.length} missing, ${extra.length} unexpected.`,
  ];
  for (const [label, entries] of [
    ["Failed files", failed],
    ["Missing files", missing],
    ["Unexpected files", extra],
    ["Runner errors", errors],
  ] as const) {
    if (entries.length) {
      details.push(`\n${label}:`, ...entries.map((entry) => `- ${entry}`));
    }
  }
  const summary = details.join("\n");
  console.log(summary);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n${summary}\n`);
  }
  return failed.length || missing.length || extra.length || errors.length ? 1 : 0;
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  if (args.length === 2 && args[0] === "--list" && args[1]) {
    const files = await discoverTests(args[1]);
    if (files.length === 0) {
      throw new Error("The built host and listener yielded no tests.");
    }
    console.log(files.join("\n"));
  } else {
    const [inventory, range] = args;
    const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(range ?? "");
    const shard = Number(match?.[1]);
    const shards = Number(match?.[2]);
    if (args.length !== 2 || !inventory || !Number.isSafeInteger(shards) || shard > shards) {
      throw new Error(
        "Usage: node --import ./scripts/tsx.mjs grogu/run-shipped-tests.mts --list METAFILE | INVENTORY SHARD/TOTAL",
      );
    }
    const reportPath = process.env.ALCOVE_SHIPPED_TEST_FILES_REPORT;
    if (reportPath) {
      process.exitCode = runShard(inventory, shard, shards, path.resolve(reportPath));
    } else {
      const scratch = mkdtempSync(path.join(tmpdir(), "alcove-shipped-tests-"));
      try {
        process.exitCode = runShard(inventory, shard, shards, path.join(scratch, "files.tsv"));
      } finally {
        rmSync(scratch, { recursive: true });
      }
    }
  }
}
