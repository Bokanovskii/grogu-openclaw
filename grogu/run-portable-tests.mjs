import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { matchesGlob } from "node:path";
import { performance } from "node:perf_hooks";
import { stripVTControlCharacters } from "node:util";
import { parse } from "yaml";

const listOnly = process.argv[2] === "--list";
const args = process.argv.slice(listOnly ? 3 : 2);
const match = /^([1-9]\d*)\/([1-9]\d*)$/u.exec(args[0] ?? "1/1");
const shard = Number(match?.[1]);
const count = Number(match?.[2]);
if (args.length > 1 || !Number.isSafeInteger(count) || shard > count) {
  throw new Error("Usage: node grogu/run-portable-tests.mjs [--list] [SHARD/TOTAL]");
}

const researchConfig = "grogu/plugins/research-topics/vitest.config.ts";
const vitestFiles = new Set(
  readFileSync(researchConfig, "utf8").match(/grogu\/[^"\s]+\.test\.ts/gu),
);
const workflow = parse(readFileSync(".github/workflows/grogu-ci.yml", "utf8"));
const prSelectors = Object.entries(workflow.jobs).flatMap(([job, definition]) =>
  (definition.steps ?? []).flatMap(({ run }) => {
    const lines = (run ?? "").replaceAll(/\\\n[ \t]*/gu, " ").split("\n");
    const patterns = (line) =>
      line.match(
        /\bgrogu\/[^\s"'`]+\.test\.[cm]?[jt]s\b|\bgrogu\/[^\s"'`]+(?:\.test|-test)\.py\b/gu,
      ) ?? [];
    const suite = definition.env?.SUITE;
    const suiteStart = suite ? lines.findIndex((line) => line.trim() === `${suite})`) : -1;
    const suiteEnd =
      suiteStart < 0
        ? -1
        : lines.findIndex((line, index) => index > suiteStart && line.trim() === ";;");
    return lines.flatMap((line) => {
      if (
        !/^\s*(?:node\b.*(?:^|\s)--test(?:\s|$)|python3\s)/u.test(line) ||
        /--test-(?:name-pattern|skip-pattern)\b/u.test(line)
      ) {
        return [];
      }
      const inputs = line.includes('"$@"')
        ? (suiteEnd < 0 ? [] : lines.slice(suiteStart + 1, suiteEnd))
            .filter((candidate) => /^\s*set -- grogu\//u.test(candidate))
            .flatMap(patterns)
        : patterns(line);
      return inputs.map((pattern) => [pattern, job]);
    });
  }),
);
const excluded = [];
const portable = [];
for (const file of execFileSync("git", ["ls-files", "-z", "--", "grogu"], { encoding: "utf8" })
  .split("\0")
  .toSorted()) {
  if (/tests\.swift$/iu.test(file)) {
    excluded.push([file, "native macOS fixture"]);
    continue;
  }
  if (!/(?:\.test\.[cm]?[jt]s|(?:\.test|-test)\.py)$/u.test(file)) {
    continue;
  }
  const source = readFileSync(file, "utf8");
  const requires = /^(?:\/\/|#) grogu-daily-requires: (.+)$/mu.exec(source)?.[1];
  const prJob = prSelectors.find(([pattern]) => matchesGlob(file, pattern))?.[1];
  if (requires) {
    excluded.push([file, requires]);
  } else if (prJob) {
    excluded.push([file, `runs in Grogu CI job ${prJob}`]);
  } else if (!file.endsWith(".py") && /\bfrom\s+["']vitest["']/u.test(source)) {
    if (!vitestFiles.has(file)) {
      throw new Error(`${file} uses Vitest but is not registered in ${researchConfig}.`);
    }
    excluded.push([file, `runs with ${researchConfig}`]);
  } else {
    portable.push(file);
  }
}
const files = portable.filter((_, index) => index % count === shard - 1);
if (shard === 1 && excluded.length > 0) {
  const report = excluded.map(([file, reason]) => `${file}: ${reason}`).join("\n");
  console.error(`Not run by the portable Linux job:\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      `\nNot run by the portable Linux job:\n\n\`\`\`\n${report}\n\`\`\`\n`,
    );
  }
}
if (listOnly) {
  console.log(files.join("\n"));
} else {
  const failed = [];
  const unstable = [];
  for (const file of files) {
    const python = file.endsWith(".py");
    const command = python ? "python3" : process.execPath;
    const commandArgs = python
      ? ["-B", file]
      : [
          "--experimental-test-module-mocks",
          "--import",
          "./scripts/tsx.mjs",
          ...(process.platform === "linux"
            ? ["--import", "./grogu/portable-test-workers.mjs"]
            : []),
          "--test",
          "--test-concurrency=1",
          "--test-timeout=300000",
          file,
        ];
    const started = performance.now();
    console.log(`::group::${file}`);
    const run = () => {
      const result = spawnSync(command, commandArgs, {
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024,
        timeout: 600_000,
      });
      process.stdout.write(result.stdout ?? "");
      process.stderr.write(result.stderr ?? "");
      if (result.error) {
        console.error(result.error.message);
      }
      return result;
    };
    const first = run();
    let result = first;
    if (first.status !== 0) {
      console.log(`Retrying ${file} once after its first failure.`);
      result = run();
      if (result.status === 0) {
        const output = stripVTControlCharacters(`${first.stdout ?? ""}\n${first.stderr ?? ""}`);
        const failure = output.match(/(?:^|\n)(?:✖ failing tests:|FAIL:|ERROR:)[\s\S]*/u)?.[0];
        const excerpt = (failure ?? output).trim().split("\n").filter(Boolean).slice(0, 5);
        const reason =
          first.error?.message ??
          (excerpt.join("\n").slice(0, 800) || `Exit: ${first.signal ?? first.status}`);
        unstable.push(`${file}\n${reason}`);
      }
    }
    console.log("::endgroup::");
    const status = result.status === 0 ? "pass" : "fail";
    console.log(
      `GROGU_DAILY\t${file}\t${((performance.now() - started) / 1000).toFixed(2)}\t${status}`,
    );
    if (status === "fail") {
      failed.push(file);
    }
  }
  if (unstable.length > 0) {
    const summary = `Grogu portable tests passed on retry (${shard}/${count}):\n\n${unstable.join("\n\n")}\n`;
    console.error(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n${summary
          .split("\n")
          .map((line) => (line ? `    ${line}` : ""))
          .join("\n")}\n`,
      );
    }
  }
  if (failed.length > 0) {
    const summary = `Grogu portable tests failed (${shard}/${count}):\n${failed.join("\n")}\n`;
    console.error(summary);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, `\n\`\`\`\n${summary}\`\`\`\n`);
    }
    process.exitCode = 1;
  }
}
