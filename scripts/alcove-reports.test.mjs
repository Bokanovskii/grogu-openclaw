import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const script = fileURLToPath(new URL("./alcove-reports.mjs", import.meta.url));
const origin = "https://alcove.example";
const requestId = "c580928c-2d8a-4f16-a09e-d13a5e4c1719";
const preload = `
import cp from "node:child_process";
import {syncBuiltinESMExports} from "node:module";
cp.execFileSync = () => "alcove_reports_" + "a".repeat(43);
syncBuiltinESMExports();
globalThis.fetch = async (url, options) => {
  if (!options.headers.Authorization.startsWith("Bearer alcove_reports_")) {
    throw new Error("Missing report-reader authorization");
  }
  return Response.json({method: options.method, url: url.href});
};
`;

function invoke(args) {
  return spawnSync(
    process.execPath,
    [
      "--import",
      `data:text/javascript,${encodeURIComponent(preload)}`,
      script,
      "--origin",
      origin,
      ...args,
    ],
    {
      encoding: "utf8",
      env: { CF_ACCESS_CLIENT_ID: "synthetic-id", CF_ACCESS_CLIENT_SECRET: "synthetic-secret" },
    },
  );
}

test("the report reader requests Health windows and details without changing the legacy time filter", () => {
  const base = `${origin}/api/protected/v1/report-reader`;
  for (const [args, route] of [
    [["--health"], "health"],
    [["--health", "--from", "100"], "health?from=100"],
    [["--health", "--from", "100", "--to", "200"], "health?from=100&to=200"],
    [["--request", requestId], `health?requestId=${requestId}`],
    [["--from", "100", "--to", "200"], "telemetry?from=100&to=200"],
  ]) {
    const result = invoke(args);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { method: "GET", url: `${base}/${route}` });
  }
  for (const args of [
    ["--health", "--request", requestId],
    ["--request", requestId, "--from", "100"],
    ["--health", "--run-id", requestId],
  ]) {
    const result = invoke(args);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /^Usage:/u);
  }
});
