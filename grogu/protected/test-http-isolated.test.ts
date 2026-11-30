import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const launcher = fileURLToPath(new URL("./test-http-isolated.sh", import.meta.url));
const darwinOnly = process.platform !== "darwin" && "requires the macOS sandbox-exec launcher";

// A copied launcher runs under the real sandbox, but a recording `node` replaces
// both the protocol check and the test runner, so no fixture work starts.
function checkout(t: TestContext) {
  const root = mkdtempSync(path.join(tmpdir(), "protected-launcher-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, "grogu/protected"), { recursive: true });
  copyFileSync(launcher, path.join(root, "grogu/protected/test-http-isolated.sh"));
  for (const artifact of [
    "dist/plugin-sdk/plugin-entry.js",
    "dist/plugin-sdk/tool-results.js",
    "dist/plugin-sdk/security-runtime.js",
    "packages/gateway-protocol/dist/protected.mjs",
  ]) {
    mkdirSync(path.dirname(path.join(root, artifact)), { recursive: true });
    writeFileSync(path.join(root, artifact), "");
  }
  mkdirSync(path.join(root, "bin"));
  writeFileSync(
    path.join(root, "bin/node"),
    '#!/bin/bash\nprintf "%s\\0" "$@" > "$(mktemp "$(dirname "$0")/call.XXXXXX")"\n',
    { mode: 0o755 },
  );
  return root;
}

function run(root: string, ...args: string[]) {
  const bin = path.join(root, "bin");
  for (const name of readdirSync(bin).filter((entry) => entry.startsWith("call."))) {
    rmSync(path.join(bin, name));
  }
  const result = spawnSync(
    "bash",
    [path.join(root, "grogu/protected/test-http-isolated.sh"), ...args],
    {
      encoding: "utf8",
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    },
  );
  const calls = readdirSync(bin)
    .filter((entry) => entry.startsWith("call."))
    .map((name) => readFileSync(path.join(bin, name), "utf8").split("\0").slice(0, -1));
  const runners = calls.filter((call) => call.includes("--test"));
  return { ...result, calls, runners };
}

function runnerFiles(result: ReturnType<typeof run>) {
  assert.equal(result.status, 0, result.stderr);
  const [runner, ...others] = result.runners;
  assert.ok(runner, "The test runner starts once.");
  assert.deepEqual(others, []);
  return { runner, files: runner.filter((arg) => arg.endsWith(".test.ts")) };
}

void test(
  "the launcher runs every file by default and only the requested files on demand",
  { skip: darwinOnly },
  (t) => {
    const root = checkout(t);
    const pattern = ["--test-name-pattern", "personal connection status"] as const;
    const all = runnerFiles(run(root, ...pattern));
    const [first, second] = all.files;
    assert.ok(first && second, "The default run covers more than one file.");

    for (const file of all.files) {
      const one = runnerFiles(run(root, ...pattern, `--file=${file}`));
      assert.deepEqual(one.files, [file]);
      const flag = one.runner.indexOf(pattern[0]);
      assert.deepEqual(one.runner.slice(flag, flag + 2), pattern);
    }

    const two = runnerFiles(
      run(root, "--file", path.basename(second), "--file", first, "--file", second),
    );
    assert.deepEqual(two.files, [first, second]);
  },
);

void test("the launcher refuses an unknown file before any check or test starts", (t) => {
  const root = checkout(t);
  for (const args of [
    ["--file=grogu/protected/chats.test.ts"],
    ["--file=../protected/http.test.ts"],
    ["--file"],
  ]) {
    const refused = run(root, ...args);
    assert.equal(refused.status, 2, args.join(" "));
    assert.match(refused.stderr, /protected HTTP test file/);
    assert.deepEqual(refused.calls, []);
  }
});

void test(
  "preflight runs the dependency checks without creating state or starting tests",
  { skip: darwinOnly },
  (t) => {
    const root = checkout(t);
    const ready = run(root, "--preflight", "--file=http.test.ts");
    assert.equal(ready.status, 0, ready.stderr);
    assert.match(ready.stdout, /preflight passed for: grogu\/protected\/http\.test\.ts\n$/);
    assert.equal(ready.calls.length, 1, "Only the protocol export check runs.");
    assert.deepEqual(ready.runners, []);
    assert.equal(existsSync(path.join(root, ".artifacts")), false);

    rmSync(path.join(root, "packages/gateway-protocol/dist/protected.mjs"));
    const missing = run(root, "--preflight");
    assert.equal(missing.status, 1);
    assert.match(
      missing.stderr,
      /Missing protected HTTP test build artifact: packages\/gateway-protocol\/dist\/protected\.mjs/,
    );
    assert.deepEqual(missing.calls, []);
  },
);
