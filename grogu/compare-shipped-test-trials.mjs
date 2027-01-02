import { execFileSync } from "node:child_process";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

function readTrial(directory) {
  const outcomes = new Map();
  for (const entry of readdirSync(directory, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || entry.name !== "shipped-test-files.tsv") {
      continue;
    }
    const report = join(entry.parentPath, entry.name);
    for (const line of readFileSync(report, "utf8").split(/\r?\n/u)) {
      if (!line) {
        continue;
      }
      const row = /^(passed|failed|skipped)\t\d+\t([^\t]+)$/u.exec(line);
      if (!row) {
        throw new Error(`Invalid outcome in ${report}: ${line}`);
      }
      const [, outcome, path] = row;
      if (outcomes.has(path) && outcomes.get(path) !== outcome) {
        throw new Error(`Conflicting outcomes for ${path} in ${directory}`);
      }
      outcomes.set(path, outcome);
    }
  }
  if (outcomes.size === 0) {
    throw new Error(`No reported test files in ${directory}`);
  }
  return outcomes;
}

const [baselineDirectory, candidateDirectory, commit = ""] = process.argv.slice(2);
const fullSha = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/u;
if (!baselineDirectory || !candidateDirectory || !fullSha.test(commit)) {
  throw new Error(
    "Usage: node grogu/compare-shipped-test-trials.mjs <baseline reports> <candidate reports> <candidate commit SHA>",
  );
}
const baseline = readTrial(baselineDirectory);
const candidate = readTrial(candidateDirectory);
const tracked = new Set(
  execFileSync("git", ["ls-tree", "-r", "--name-only", "-z", commit], {
    encoding: "utf8",
    maxBuffer: 8 * 1024 * 1024,
  }).split("\0"),
);
for (const path of candidate.keys()) {
  if (!tracked.has(path)) {
    throw new Error(`Candidate report includes ${path}, which is not tracked at ${commit}`);
  }
}
const files = [...baseline.keys()].toSorted();
const passed = files.filter((path) => baseline.get(path) === "passed");
const regressions = passed.filter((path) => candidate.get(path) === "failed");
const omitted = passed.filter(
  (path) =>
    tracked.has(path) && candidate.get(path) !== "passed" && candidate.get(path) !== "failed",
);
for (const [label, paths] of [
  [
    "newly failing",
    files.filter((path) => baseline.get(path) !== "failed" && candidate.get(path) === "failed"),
  ],
  [
    "newly passing",
    files.filter((path) => baseline.get(path) !== "passed" && candidate.get(path) === "passed"),
  ],
  ["deleted", files.filter((path) => !tracked.has(path))],
  ["passed before but not run", omitted],
]) {
  console.log(`${label}: ${paths.length}${paths.map((path) => `\n  ${path}`).join("")}`);
}
process.exitCode = Number(regressions.length > 0 || omitted.length > 0);
