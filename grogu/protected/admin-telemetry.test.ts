import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { readAdminTelemetry } from "./admin-telemetry.js";
import { MEMBER_WORKER_TOOL_RESULT_BYTES } from "./member-worker-contract.js";
import { telemetryDatabaseName } from "./telemetry-contract.js";

test("admin telemetry SQL keeps whole rows, pages explicitly, and opens only for reads", async (t) => {
  const stateDir = await mkdtemp(path.join(tmpdir(), "admin-telemetry-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const directory = path.join(stateDir, "telemetry");
  await mkdir(directory, { mode: 0o700 });
  const filename = path.join(directory, telemetryDatabaseName);
  {
    using writer = new DatabaseSync(filename);
    writer.exec("CREATE TABLE traces (trace_id INTEGER PRIMARY KEY, outcome TEXT NOT NULL)");
    const insert = writer.prepare("INSERT INTO traces VALUES (?, ?)");
    for (let id = 1; id <= 13; id++) {
      insert.run(id, "é".repeat(4_000));
    }
  }
  await chmod(filename, 0o600);
  const stopped = new AbortController();
  const read = (sql: string) => readAdminTelemetry(stateDir, sql, stopped.signal);
  const sql = "SELECT trace_id, outcome FROM traces ORDER BY trace_id";
  const start = await read(sql);
  assert.equal(start.failed, false);
  assert.ok(Buffer.byteLength(start.text) <= MEMBER_WORKER_TOOL_RESULT_BYTES);
  const page = JSON.parse(start.text);
  assert.equal(page.totalRows, 13);
  assert.equal(page.returnedRows, 3);
  assert.equal(page.truncated, true);
  assert.match(page.message, /ORDER BY and LIMIT\/OFFSET/u);
  assert.deepEqual(
    page.rows,
    [1, 2, 3].map((id) => [id, "é".repeat(4_000)]),
  );
  const next = await read(`${sql} LIMIT 2 OFFSET ${page.returnedRows}`);
  assert.deepEqual(JSON.parse(next.text), {
    columns: ["trace_id", "outcome"],
    returnedRows: 2,
    totalRows: 2,
    truncated: false,
    rows: [4, 5].map((id) => [id, "é".repeat(4_000)]),
  });

  const large = await read("SELECT outcome || outcome || outcome || outcome AS detail FROM traces");
  assert.equal(large.failed, false);
  const oversized = JSON.parse(large.text);
  assert.deepEqual(oversized.rows, []);
  assert.deepEqual(oversized.firstRowColumns, [{ name: "detail", bytes: 32_002 }]);
  assert.equal(oversized.totalRows, 13);
  assert.match(oversized.message, /substr\(\) or json_extract\(\)/u);

  for (const [statement, expected, code] of [
    ["DELETE FROM traces RETURNING trace_id", /not authorized/u, "telemetry_sql_not_read_only"],
    ["ATTACH DATABASE ':memory:' AS other", /not authorized/u, "telemetry_sql_not_read_only"],
    ["PRAGMA journal_mode=delete", /not authorized/u, "telemetry_sql_not_read_only"],
    ["SELECT load_extension('unavailable')", /not authorized/u, "telemetry_sql_not_read_only"],
    ["SELECT 1; SELECT 2", /one read-only SQL statement/u, "telemetry_sql_multiple_statements"],
    ["-- no statement", /Provide one read-only SQL statement/u, "telemetry_sql_prepare_failed"],
    ["SELECT missing FROM traces", /no such column: missing/u, "telemetry_sql_prepare_failed"],
    ["SELECT abs(-9223372036854775808)", /integer overflow/u, "telemetry_sql_execute_failed"],
  ] as const) {
    const result = await read(statement);
    assert.ok(result.failed, statement);
    assert.equal(result.code, code, statement);
    assert.match(JSON.parse(result.text).error, expected, statement);
  }
  assert.deepEqual(JSON.parse((await read("SELECT count(*) FROM traces")).text).rows, [[13]]);

  const stopping = read(
    "WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n) SELECT max(i) FROM n",
  );
  const reason = new Error("Turn stopped");
  stopped.abort(reason);
  await assert.rejects(stopping, (error) => error === reason);
});
