import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const guard = fileURLToPath(new URL("./check-alcove-repo-paths.mjs", import.meta.url));

test("checks named plugin loads against tracked sources and requires current exceptions", (t) => {
  const cwd = mkdtempSync(join(tmpdir(), "alcove-repo-paths-"));
  t.after(() => rmSync(cwd, { force: true, recursive: true }));
  const write = (path, contents) => {
    const file = join(cwd, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, contents);
  };
  const git = (...args) => execFileSync("git", args, { cwd, stdio: "pipe" });
  const run = () => spawnSync(process.execPath, [guard], { cwd, encoding: "utf8" });
  const load = (dir, artifact) =>
    `loadBundledPluginPublicSurfaceModuleSyncCore({dirName: "${dir}", artifactBasename: "${artifact}"});`;
  mkdirSync(join(cwd, ".github/workflows"), { recursive: true });
  mkdirSync(join(cwd, "packages"));
  git("init", "--quiet");
  write("package.json", '{"scripts":{}}');
  write("extensions/kept/openclaw.plugin.json", '{"id":"kept-id"}');
  write("extensions/kept/api.ts", "");
  write(
    "src/use.ts",
    `${load("kept", "api.js")}\nloadBundledPluginFacade({ pluginId: "kept-id" });`,
  );
  write("src/gateway/github-public-api.ts", load("github", "api.js"));
  write("src/worker/browser-runtime.ts", load("browser", "runtime-api.js").repeat(2));
  git("add", ".");
  const valid = run();
  assert.ifError(valid.error);
  assert.equal(valid.status, 0, valid.stderr);

  write("src/plugin-sdk/browser-maintenance.ts", load("browser", "browser-maintenance.js"));
  git("add", "src/plugin-sdk/browser-maintenance.ts");
  write("extensions/retired/openclaw.plugin.json", '{"id":"retired"}');
  write("extensions/retired/api.ts", "");
  write(
    "src/use.ts",
    `${load("retired", "api.js")}\n${load("kept", "missing.js")}\nloadBundledPluginFacade({ pluginId: "retired" });`,
  );
  write("src/gateway/github-public-api.ts", "");
  const invalid = run();
  assert.ifError(invalid.error);
  assert.equal(invalid.status, 1, invalid.stderr);
  assert.match(invalid.stderr, /src\/use\.ts: extensions\/retired\/api\.js/u);
  assert.match(invalid.stderr, /src\/use\.ts: extensions\/kept\/missing\.js/u);
  assert.match(invalid.stderr, /src\/use\.ts: bundled plugin ID retired/u);
  assert.match(
    invalid.stderr,
    /src\/plugin-sdk\/browser-maintenance\.ts: extensions\/browser\/browser-maintenance\.js/u,
  );
  assert.match(invalid.stderr, /github\/api\.js \(remove stale Gateway server exception\)/u);
});
