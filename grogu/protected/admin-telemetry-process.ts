import { constants, DatabaseSync } from "node:sqlite";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";
import type { AdminTelemetryFailureCode, AdminTelemetryReply } from "./admin-telemetry.js";

type Query = {
  filename: string;
  sql: string;
  maxBytes: number;
  catalog: ReadonlyArray<readonly [string, string, string, readonly string[]]>;
};
const paging =
  "Result truncated. Aggregate, select fewer columns, or page with ORDER BY and LIMIT/OFFSET or a condition on the last row's key.";
const oversized =
  "The first row does not fit. Select fewer columns or use substr() or json_extract() to narrow large values.";

function encodeQuery({ filename, sql, maxBytes, catalog }: Query): AdminTelemetryReply {
  const errorResult = (code: AdminTelemetryFailureCode, message: string): AdminTelemetryReply => {
    const text = JSON.stringify({ error: message });
    return {
      failed: true,
      code,
      text:
        Buffer.byteLength(text) <= maxBytes
          ? text
          : JSON.stringify({
              error: "SQLite returned an error too long to send. Simplify the query.",
            }),
    };
  };
  using db = new DatabaseSync(filename, { readOnly: true, allowExtension: false, defensive: true });
  db.exec(
    "CREATE TEMP TABLE telemetry_catalog (kind TEXT, name TEXT, description TEXT, fields_json TEXT)",
  );
  const describe = db.prepare("INSERT INTO telemetry_catalog VALUES (?, ?, ?, ?)");
  for (const [kind, name, description, fields] of catalog) {
    describe.run(kind, name, description, JSON.stringify(fields));
  }
  let denied = false;
  db.setAuthorizer((action, _first, name) => {
    switch (action) {
      case constants.SQLITE_SELECT:
      case constants.SQLITE_READ:
      case constants.SQLITE_RECURSIVE:
        return constants.SQLITE_OK;
      case constants.SQLITE_FUNCTION:
        if (name?.toLowerCase() !== "load_extension") {
          return constants.SQLITE_OK;
        }
        break;
      default:
        break;
    }
    denied = true;
    return constants.SQLITE_DENY;
  });
  let prepared = false;
  try {
    const query = db.prepare(sql);
    prepared = true;
    if (sql.slice(query.sourceSQL.length).trim()) {
      return errorResult(
        "telemetry_sql_multiple_statements",
        "Use one read-only SQL statement at a time.",
      );
    }
    query.setReadBigInts(true);
    query.setReturnArrays(true);
    const columns = query.columns().map(({ name }) => name);
    let totalRows = 0;
    let rowsBytes = 0;
    let firstRowColumns: { name: string; bytes: number }[] | undefined;
    const rows: string[] = [];
    const header = (returnedRows: number, total: number, truncated: boolean) =>
      JSON.stringify({
        columns,
        returnedRows,
        totalRows: total,
        truncated,
        ...(truncated && { message: firstRowColumns ? oversized : paging }),
        ...(firstRowColumns && { firstRowColumns }),
      });
    const rowsFieldBytes = Buffer.byteLength(',"rows":[]');
    const minimumBytes = Buffer.byteLength(header(0, 0, false)) + rowsFieldBytes;
    if (minimumBytes > maxBytes) {
      return errorResult(
        "telemetry_sql_result_too_large",
        "The column names are too large to send. Select fewer columns or use shorter aliases.",
      );
    }
    for (const row of query.iterate()) {
      totalRows++;
      if (totalRows !== rows.length + 1) {
        continue;
      }
      const values = Object.values(row).map((value) =>
        JSON.stringify(
          typeof value === "bigint"
            ? Number.isSafeInteger(Number(value))
              ? Number(value)
              : value.toString()
            : value instanceof Uint8Array
              ? { base64: Buffer.from(value).toString("base64") }
              : typeof value === "number" && !Number.isFinite(value)
                ? String(value)
                : value,
        ),
      );
      const bytes =
        2 +
        values.reduce((sum, value) => sum + Buffer.byteLength(value), 0) +
        Math.max(0, values.length - 1) +
        Number(rows.length > 0);
      if (totalRows === 1) {
        firstRowColumns = columns.map((name, i) => {
          const value = values[i];
          if (value === undefined) {
            throw new Error("SQLite returned fewer values than columns.");
          }
          return { name, bytes: Buffer.byteLength(value) };
        });
      }
      if (minimumBytes + rowsBytes + bytes <= maxBytes) {
        rows.push(`[${values.join(",")}]`);
        rowsBytes += bytes;
      }
    }
    const first = firstRowColumns;
    while (true) {
      firstRowColumns = rows.length === 0 ? first : undefined;
      const metadata = header(rows.length, totalRows, rows.length < totalRows);
      if (Buffer.byteLength(metadata) + rowsFieldBytes + rowsBytes <= maxBytes) {
        return { failed: false, text: `${metadata.slice(0, -1)},"rows":[${rows.join(",")}]}` };
      }
      const last = rows.pop();
      if (last === undefined) {
        return errorResult(
          "telemetry_sql_result_too_large",
          "The result metadata does not fit. Select fewer columns or use shorter aliases.",
        );
      }
      rowsBytes -= Buffer.byteLength(last) + Number(rows.length > 0);
    }
  } catch (error) {
    if (
      !prepared &&
      error instanceof Error &&
      "code" in error &&
      error.code === "ERR_INVALID_ARG_VALUE"
    ) {
      return errorResult("telemetry_sql_prepare_failed", "Provide one read-only SQL statement.");
    }
    if (error instanceof Error && "code" in error && error.code === "ERR_SQLITE_ERROR") {
      return errorResult(
        denied
          ? "telemetry_sql_not_read_only"
          : prepared
            ? "telemetry_sql_execute_failed"
            : "telemetry_sql_prepare_failed",
        error.message,
      );
    }
    throw error;
  }
}

if (isMainThread) {
  // An abrupt host exit must not wait for the worker's synchronous SQLite call.
  process.once("disconnect", () => process.kill(process.pid, "SIGKILL"));
  process.once("message", (query: Query) => {
    const worker = new Worker(new URL(import.meta.url), { workerData: query });
    worker.once("error", () => process.exit(1));
    worker.once("message", (reply: ReturnType<typeof encodeQuery>) => {
      process.send?.(reply, (error) => process.exit(error ? 1 : 0));
    });
  });
} else {
  // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node's worker port has no origin.
  parentPort?.postMessage(encodeQuery(workerData));
}
