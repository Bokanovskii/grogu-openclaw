import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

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
const externalFixtures = new Set([
  "grogu/protected/http.test.ts", // macOS network isolation
  "grogu/deploy/member_worker_browser.test.py", // operator-supplied browser and policy fixtures
]);
const files = execFileSync("git", ["ls-files", "-z", "--", "grogu"], { encoding: "utf8" })
  .split("\0")
  .filter((file) => /(?:\.test\.[cm]?[jt]s|(?:\.test|-test)\.py)$/u.test(file))
  .filter((file) => !externalFixtures.has(file))
  .filter((file) => {
    if (!file.endsWith(".py") && /\bfrom\s+["']vitest["']/u.test(readFileSync(file, "utf8"))) {
      if (!vitestFiles.has(file)) {
        throw new Error(`${file} uses Vitest but is not registered in ${researchConfig}.`);
      }
      return false;
    }
    return true;
  })
  .toSorted()
  .filter((_, index) => index % count === shard - 1);
if (listOnly) {
  console.log(files.join("\n"));
} else {
  const failed = [];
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
    const result = spawnSync(command, commandArgs, {
      stdio: "inherit",
      timeout: 330_000,
    });
    console.log("::endgroup::");
    const status = result.status === 0 ? "pass" : "fail";
    if (result.error) {
      console.error(result.error.message);
    }
    console.log(
      `GROGU_DAILY\t${file}\t${((performance.now() - started) / 1000).toFixed(2)}\t${status}`,
    );
    if (status === "fail") {
      failed.push(file);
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
