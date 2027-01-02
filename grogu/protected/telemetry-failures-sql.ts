export const telemetryFailureFactFields = [
  "field",
  "schema_path",
  "file",
  "line",
  "column",
] as const;

const failureTable = `
  failure_id TEXT PRIMARY KEY NOT NULL,
  at_ms INTEGER NOT NULL,
  trace_id TEXT,
  kind TEXT NOT NULL,
  reason TEXT NOT NULL,
  route TEXT,
  method TEXT,
  status INTEGER,
  latency_ms INTEGER,
  error TEXT,
  request_id TEXT,
  build TEXT,
  count INTEGER NOT NULL,
  test_traffic INTEGER CHECK (test_traffic = 1),
  facts_json TEXT NOT NULL DEFAULT '{}' CHECK (json_type(facts_json) = 'object')
`;
const failuresIndex = "CREATE INDEX failures_recent ON failures(at_ms);";

export const createTelemetryFailures = `CREATE TABLE failures (${failureTable}) STRICT; ${failuresIndex}`;

export function migrateTelemetryFailures(version: 2 | 3 | 4) {
  const location = (name: "file" | "line" | "column") => (version === 4 ? name : "NULL");
  return `
    CREATE TABLE failures_v5 (${failureTable}) STRICT;
    INSERT INTO failures_v5 (
      failure_id, at_ms, trace_id, kind, reason, route, method, status, latency_ms, error,
      request_id, build, count, test_traffic, facts_json
    )
    SELECT failure_id, at_ms, trace_id, kind, reason, route, method, status, latency_ms, error,
      request_id, build, count, ${version >= 3 ? "test_traffic" : "NULL"},
      json_patch('{}', json_object(
        'field', field, 'schema_path', schema_path,
        'file', ${location("file")}, 'line', ${location("line")}, 'column', ${location("column")}
      ))
    FROM failures;
    DROP TABLE failures;
    ALTER TABLE failures_v5 RENAME TO failures;
    ${failuresIndex}
  `;
}
