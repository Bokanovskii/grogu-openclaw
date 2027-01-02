import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { sql } from "kysely";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../src/infra/kysely-sync.js";
import {
  openNodeSqliteDatabase,
  resolveExistingSqliteFileUri,
} from "../../src/infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../src/infra/sqlite-transaction.js";
import { prepareSqliteDatabaseDirectory } from "../../src/infra/sqlite-wal-filesystem.js";
import { serveOwnedWorkerTasks } from "../../src/infra/worker-task-server.js";
import type { ProtectedFailure } from "./api-response-outcomes.js";
import type { WriteDiagnostic } from "./telemetry-catalog.js";
import {
  automationPushFacts,
  automationPushTtlSeconds,
  preparedTelemetryWrite,
  prepareTelemetryWrite,
  telemetryDatabaseName,
  telemetryRejection,
  telemetrySchemaVersion,
  telemetryWorkerCommand,
  type AutomationPushUpdate,
  type TelemetryRejection,
  type TelemetryWorkerWrite,
  type TelemetryWrite,
  type TelemetryWriteResult,
} from "./telemetry-contract.js";
import {
  createTelemetryFailures,
  migrateTelemetryFailures,
  type telemetryFailureFactFields,
} from "./telemetry-failures-sql.js";
import { resolveProtectedTelemetryDatabase } from "./telemetry-store-path.js";

type FailureFields<T> = T extends ProtectedFailure ? keyof T : never;
type FailureValue<T, K> = T extends ProtectedFailure ? (K extends keyof T ? T[K] : never) : never;
type FailureColumn = Exclude<
  FailureFields<ProtectedFailure>,
  (typeof telemetryFailureFactFields)[number]
>;

function storageFailure(failure: ProtectedFailure) {
  switch (failure.kind) {
    case "http": {
      const { field, ...columns } = failure;
      return { ...columns, facts_json: JSON.stringify(field === null ? {} : { field }) };
    }
    case "crash":
    case "connection":
    case "response":
    case "stream": {
      const { schema_path, file, line, column, ...columns } = failure;
      return {
        ...columns,
        facts_json: JSON.stringify({
          ...(schema_path !== null && { schema_path }),
          file,
          line,
          column,
        }),
      };
    }
    case "send":
    case "host":
      return failure;
  }
}

type TelemetryDatabase = {
  traces: TelemetryWrite["traces"][number];
  spans: TelemetryWrite["spans"][number];
  failures: {
    [K in FailureColumn]: FailureValue<ProtectedFailure, K> | null;
  } & {
    facts_json: string | undefined;
  };
  events:
    | (Omit<TelemetryWrite["events"][number], "facts"> & { facts_json: string })
    | (WriteDiagnostic & {
        event_id: string;
        trace_id: string;
        span_id: null;
        at_ms: number;
        recorded_at_ms: number;
        source: "telemetry";
        schema_version: 1;
        phase: null;
        http_status: null;
        facts_json: string;
      });
};

function openTelemetryDatabase(directory: string, create = true): DatabaseSync {
  const filename = resolveProtectedTelemetryDatabase(directory, create);
  if (!filename) {
    throw new Error("Protected telemetry database disappeared before opening");
  }
  prepareSqliteDatabaseDirectory(filename);
  fs.closeSync(
    fs.openSync(
      filename,
      (create ? fs.constants.O_CREAT : 0) | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR,
      0o600,
    ),
  );
  const db = openNodeSqliteDatabase(create ? filename : resolveExistingSqliteFileUri(filename));
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;");
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") {
      throw new Error("Protected telemetry requires SQLite WAL mode");
    }
    runSqliteImmediateTransactionSync(db, () => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === telemetrySchemaVersion) {
        return;
      }
      if (version !== 0 && version !== 1 && version !== 2 && version !== 3 && version !== 4) {
        throw new Error("Unsupported protected telemetry schema version");
      }
      if (version === 0) {
        db.exec(`
        CREATE TABLE traces (
          trace_id TEXT PRIMARY KEY NOT NULL,
          request_id TEXT,
          feature TEXT NOT NULL,
          trigger TEXT,
          started_at_ms INTEGER NOT NULL,
          ended_at_ms INTEGER,
          outcome TEXT NOT NULL,
          CHECK (ended_at_ms IS NULL OR ended_at_ms >= started_at_ms)
        ) STRICT;
        CREATE TABLE spans (
          trace_id TEXT NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
          span_id TEXT NOT NULL,
          parent_span_id TEXT,
          kind TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          operation TEXT,
          started_at_ms INTEGER,
          ended_at_ms INTEGER,
          outcome TEXT NOT NULL,
          PRIMARY KEY (trace_id, span_id),
          FOREIGN KEY (trace_id, parent_span_id)
            REFERENCES spans(trace_id, span_id) DEFERRABLE INITIALLY DEFERRED,
          CHECK (parent_span_id IS NULL OR parent_span_id <> span_id),
          CHECK (ended_at_ms IS NULL OR started_at_ms IS NULL OR ended_at_ms >= started_at_ms)
        ) STRICT;
        CREATE TABLE events (
          event_id TEXT PRIMARY KEY NOT NULL,
          trace_id TEXT NOT NULL REFERENCES traces(trace_id) ON DELETE CASCADE,
          span_id TEXT,
          at_ms INTEGER NOT NULL,
          recorded_at_ms INTEGER NOT NULL,
          source TEXT NOT NULL,
          type TEXT NOT NULL,
          schema_version INTEGER NOT NULL,
          phase TEXT,
          reason TEXT,
          http_status INTEGER,
          facts_json TEXT NOT NULL CHECK (json_type(facts_json) = 'object'),
          FOREIGN KEY (trace_id, span_id) REFERENCES spans(trace_id, span_id) ON DELETE CASCADE
        ) STRICT;
        CREATE INDEX traces_recent ON traces(started_at_ms);
        CREATE INDEX traces_feature_recent ON traces(feature, started_at_ms);
        CREATE INDEX traces_request ON traces(request_id) WHERE request_id IS NOT NULL;
        CREATE INDEX spans_parent ON spans(trace_id, parent_span_id);
        CREATE INDEX spans_model_recent ON spans(provider, model, ended_at_ms) WHERE provider IS NOT NULL;
        CREATE INDEX spans_operation_recent ON spans(operation, ended_at_ms) WHERE operation IS NOT NULL;
        CREATE INDEX events_timeline ON events(trace_id, at_ms, event_id);
        CREATE INDEX events_span_timeline ON events(trace_id, span_id, at_ms);
        CREATE INDEX events_type_recent ON events(type, at_ms);
        `);
      }
      if (version === 0 || version === 1) {
        db.exec(createTelemetryFailures);
      } else {
        db.exec(migrateTelemetryFailures(version));
      }
      db.exec(`PRAGMA user_version=${telemetrySchemaVersion}`);
    });
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

if (isMainThread || typeof workerData !== "string" || !path.isAbsolute(workerData)) {
  throw new Error("Protected telemetry writes require an owned worker and an absolute store path");
}

const directory: string = workerData;
let db: DatabaseSync | undefined;

function recordWriteDiagnostic(
  database: DatabaseSync,
  diagnostic: WriteDiagnostic,
  {
    traceId,
    id = randomUUID(),
    facts = {},
  }: { traceId?: unknown; id?: string; facts?: object } = {},
) {
  const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
  const now = Date.now();
  const knownTrace =
    typeof traceId === "string" &&
    database.prepare("SELECT 1 FROM traces WHERE trace_id = ?").get(traceId)
      ? traceId
      : undefined;
  if (!knownTrace) {
    executeSqliteQuerySync(
      database,
      queries.insertInto("traces").values({
        trace_id: id,
        request_id: null,
        feature: "telemetry",
        trigger: null,
        started_at_ms: now,
        ended_at_ms: now,
        outcome:
          diagnostic.type === "telemetry.write_committed" ||
          diagnostic.type === "telemetry.write_recovered"
            ? "complete"
            : "failed",
      }),
    );
  }
  executeSqliteQuerySync(
    database,
    queries.insertInto("events").values({
      event_id: id,
      trace_id: knownTrace ?? id,
      span_id: null,
      at_ms: now,
      recorded_at_ms: now,
      source: "telemetry",
      ...diagnostic,
      schema_version: 1,
      phase: null,
      http_status: null,
      facts_json: JSON.stringify(facts),
    }),
  );
}

function sqliteErrorCode(error: unknown): number | undefined {
  return error instanceof Error && "errcode" in error && typeof error.errcode === "number"
    ? error.errcode
    : undefined;
}

function insertRecord(
  reject: (details: TelemetryRejection, reason: "constraint_failed") => void,
  kind: "trace" | "span" | "event",
  row: unknown,
  insert: () => void,
) {
  try {
    insert();
  } catch (error) {
    const code = sqliteErrorCode(error);
    if (code === undefined || (code & 255) !== 19) {
      throw error;
    }
    reject(
      telemetryRejection(kind, row, [
        {
          code: `sqlite_constraint_${code}`,
          path: code === 1555 ? [kind === "trace" ? "trace_id" : `${kind}_id`] : [],
        },
      ]),
      "constraint_failed",
    );
  }
}

function writeBatch(database: DatabaseSync, input: TelemetryWorkerWrite): TelemetryWriteResult {
  if (input.replay) {
    const saved = database.prepare("SELECT type FROM events WHERE event_id = ?").get(input.id);
    if (
      saved?.type === "telemetry.write_committed" ||
      saved?.type === "telemetry.write_recovered"
    ) {
      return "committed";
    }
    if (saved?.type === "telemetry.write_failed") {
      return "rejected";
    }
  }
  const records = input.replay
    ? (preparedTelemetryWrite.safeParse(input.records).data ?? prepareTelemetryWrite(input.records))
    : prepareTelemetryWrite(input.records);
  const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
  const rejected =
    records.rejections.some(({ record }) => record === "batch") &&
    !records.traces.length &&
    !records.spans.length &&
    !records.events.length &&
    !records.failures.length;
  const failureOnly =
    !records.traces.length &&
    !records.spans.length &&
    !records.events.length &&
    records.failures.length > 0;
  runSqliteImmediateTransactionSync(database, () => {
    const reject = (
      details: TelemetryRejection,
      reason: Extract<WriteDiagnostic, { type: "telemetry.record_rejected" }>["reason"],
    ) => {
      recordWriteDiagnostic(
        database,
        { type: "telemetry.record_rejected", reason },
        { traceId: details.traceId, facts: details },
      );
    };
    const hasTrace = database.prepare("SELECT 1 FROM traces WHERE trace_id = ?");
    const hasSpan = database.prepare("SELECT 1 FROM spans WHERE trace_id = ? AND span_id = ?");
    const missingParent = (
      kind: "span" | "event",
      row: { trace_id: string; parent_span_id?: string | null; span_id: string | null },
      field: "trace_id" | "parent_span_id" | "span_id",
    ) =>
      reject(
        telemetryRejection(
          kind,
          row,
          [{ code: "missing_parent", path: [field] }],
          row[field] ?? undefined,
        ),
        "missing_parent",
      );
    const runningTrace = database.prepare(
      "SELECT 1 FROM traces WHERE trace_id = ? AND feature = ? AND outcome = 'running'",
    );
    for (const trace of records.traces) {
      insertRecord(reject, "trace", trace, () => {
        const row = queries.insertInto("traces").values(trace);
        const insert =
          trace.feature === "worker.memory"
            ? row.onConflict((conflict) => conflict.column("trace_id").doNothing())
            : row;
        const chat = trace.feature === "chat" || trace.feature === "side-chat";
        executeSqliteQuerySync(
          database,
          trace.feature === "automation" || trace.feature === "research"
            ? insert.onConflict((conflict) =>
                conflict
                  .column("trace_id")
                  .doUpdateSet({ outcome: trace.outcome, ended_at_ms: trace.ended_at_ms })
                  .where("traces.feature", "=", trace.feature)
                  .where("traces.outcome", "in", ["pending", "running", "interrupted"]),
              )
            : // A chat opened by its first live event ends here; a finished chat stays a duplicate.
              chat && runningTrace.get(trace.trace_id, trace.feature)
              ? queries
                  .updateTable("traces")
                  .set({
                    request_id: trace.request_id,
                    outcome: trace.outcome,
                    ended_at_ms: trace.ended_at_ms,
                  })
                  .where("trace_id", "=", trace.trace_id)
              : insert,
        );
      });
    }
    let remaining = records.spans;
    while (remaining.length) {
      const deferred: typeof remaining = [];
      for (const span of remaining) {
        if (!hasTrace.get(span.trace_id)) {
          missingParent("span", span, "trace_id");
        } else if (
          span.parent_span_id !== null &&
          !hasSpan.get(span.trace_id, span.parent_span_id)
        ) {
          deferred.push(span);
        } else {
          insertRecord(reject, "span", span, () => {
            executeSqliteQuerySync(database, queries.insertInto("spans").values(span));
          });
        }
      }
      if (deferred.length === remaining.length) {
        for (const span of deferred) {
          missingParent("span", span, "parent_span_id");
        }
        break;
      }
      remaining = deferred;
    }
    for (const row of records.events) {
      const { facts, ...event } = row;
      if (!hasTrace.get(row.trace_id)) {
        missingParent("event", row, "trace_id");
      } else if (row.span_id !== null && !hasSpan.get(row.trace_id, row.span_id)) {
        missingParent("event", row, "span_id");
      } else {
        insertRecord(reject, "event", row, () => {
          // Only the writer can assign a restart-safe turn order within this trace.
          const storedFacts =
            row.type === "turn.timing"
              ? {
                  ...facts,
                  turn_ordinal:
                    1 +
                    (executeSqliteQuerySync(
                      database,
                      queries
                        .selectFrom("events")
                        .select(({ fn }) => fn.countAll<number>().as("count"))
                        .where("trace_id", "=", row.trace_id)
                        .where("type", "=", "turn.timing"),
                    ).rows[0]?.count ?? 0),
                }
              : facts;
          const insert = queries
            .insertInto("events")
            .values({ ...event, facts_json: JSON.stringify(storedFacts) });
          const { event_id: _eventId, ...latest } = event;
          executeSqliteQuerySync(
            database,
            // Live lifecycle rows keep one identity as their facts change.
            row.type === "tool.call" ||
              row.type === "model.attempt" ||
              row.type === "sdk.compaction"
              ? insert.onConflict((conflict) =>
                  conflict
                    .column("event_id")
                    .doUpdateSet({ ...latest, facts_json: JSON.stringify(storedFacts) })
                    .where("events.trace_id", "=", row.trace_id)
                    .where("events.type", "=", row.type),
                )
              : row.type === "worker.memory" ||
                  (row.type === "automation.lifecycle" &&
                    row.reason === "member_inactive" &&
                    row.facts.outcome === "refused" &&
                    row.event_id === row.trace_id)
                ? insert.onConflict((conflict) => conflict.column("event_id").doNothing())
                : insert,
          );
          if (row.type === "worker.memory" && row.facts.oom_kills_since_boot > 0) {
            // Samples can be skipped. Count only increases over this boot's durable high-water mark.
            const previous =
              executeSqliteQuerySync(
                database,
                queries
                  .selectFrom("events")
                  .select(
                    sql<number>`max(json_extract(facts_json, '$.oom_kills_since_boot'))`.as(
                      "kills",
                    ),
                  )
                  .where("type", "=", "worker.memory")
                  .where("event_id", "!=", row.event_id)
                  .where(
                    sql<string>`json_extract(facts_json, '$.sample_series_id')`,
                    "=",
                    row.facts.sample_series_id,
                  ),
              ).rows[0]?.kills ?? 0;
            const count = row.facts.oom_kills_since_boot - previous;
            if (count > 0) {
              executeSqliteQuerySync(
                database,
                queries
                  .insertInto("failures")
                  .values({
                    kind: "host",
                    reason: "worker_oom_kill",
                    failure_id: row.event_id,
                    at_ms: row.at_ms,
                    count,
                  })
                  .onConflict((conflict) => conflict.column("failure_id").doNothing()),
              );
            }
          }
        });
      }
    }
    for (const details of records.rejections) {
      reject(details, "invalid_contract");
    }
    for (const failure of records.failures) {
      executeSqliteQuerySync(
        database,
        queries
          .insertInto("failures")
          .values(storageFailure(failure))
          .onConflict((conflict) => conflict.column("failure_id").doNothing()),
      );
    }
    // The stable failure IDs are their own replay receipts; do not create run traces for them.
    if (failureOnly) {
      return;
    }
    recordWriteDiagnostic(
      database,
      rejected
        ? { type: "telemetry.write_failed", reason: "invalid_batch_contract" }
        : input.replay
          ? { type: "telemetry.write_recovered", reason: input.replay.reason }
          : { type: "telemetry.write_committed", reason: null },
      {
        id: input.id,
        traceId:
          records.traces[0]?.trace_id ?? records.spans[0]?.trace_id ?? records.events[0]?.trace_id,
        ...(input.replay && {
          facts: { failed_at_ms: input.replay.atMs, version: input.replay.version },
        }),
      },
    );
  });
  return rejected ? "rejected" : "committed";
}

const retentionBatchSize = 500;
const pushReceiptClockSkewMs = 5 * 60_000;

function updateAutomationPush(database: DatabaseSync, update: AutomationPushUpdate) {
  const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
  return runSqliteImmediateTransactionSync(database, () => {
    const row = executeSqliteQuerySync(
      database,
      queries
        .selectFrom("events")
        .select(["at_ms", "facts_json"])
        .where("event_id", "=", update.eventId)
        .where("type", "=", "automation.push"),
    ).rows[0];
    if (!row) {
      return false;
    }
    const facts = automationPushFacts.parse(JSON.parse(row.facts_json));
    if (update.kind === "accepted") {
      if (facts.accepted_at_ms !== null || update.acceptedAtMs < row.at_ms) {
        return true;
      }
      facts.accepted_at_ms = update.acceptedAtMs;
    } else {
      if (
        facts.receipt_at_ms !== null ||
        update.receiptAtMs - row.at_ms > automationPushTtlSeconds * 1_000 ||
        update.receivedAtMs < row.at_ms - pushReceiptClockSkewMs ||
        update.shownAtMs < update.receivedAtMs ||
        update.shownAtMs > update.receiptAtMs + pushReceiptClockSkewMs
      ) {
        return true;
      }
      facts.worker_received_at_ms = update.receivedAtMs;
      facts.worker_shown_at_ms = update.shownAtMs;
      facts.receipt_at_ms = update.receiptAtMs;
    }
    if (facts.accepted_at_ms !== null && facts.worker_received_at_ms !== null) {
      facts.delivery_delay_ms = Math.max(0, facts.worker_received_at_ms - facts.accepted_at_ms);
    }
    executeSqliteQuerySync(
      database,
      queries
        .updateTable("events")
        .set({ facts_json: JSON.stringify(facts) })
        .where("event_id", "=", update.eventId),
    );
    return true;
  });
}

serveOwnedWorkerTasks<TelemetryWriteResult>(
  (input) => {
    const command = telemetryWorkerCommand.parse(input);
    if ("id" in command) {
      return writeBatch((db ??= openTelemetryDatabase(directory)), command);
    }
    if (!db) {
      if (!fs.lstatSync(path.join(directory, telemetryDatabaseName), { throwIfNoEntry: false })) {
        return "pushUpdate" in command && command.pushUpdate.kind === "shown"
          ? "push_event_not_found"
          : "committed";
      }
      db = openTelemetryDatabase(directory, false);
    }
    if ("pushUpdate" in command) {
      const found = updateAutomationPush(db, command.pushUpdate);
      return !found && command.pushUpdate.kind === "shown" ? "push_event_not_found" : "committed";
    }
    const queries = getNodeSqliteKysely<TelemetryDatabase>(db);
    // A chat still running from an earlier host process can no longer finish.
    executeSqliteQuerySync(
      db,
      queries
        .updateTable("traces")
        .set({ outcome: "interrupted" })
        .where("feature", "in", ["chat", "side-chat"])
        .where("outcome", "=", "running")
        .where("started_at_ms", "<", command.hostStartedAtMs),
    );
    executeSqliteQuerySync(
      db,
      queries
        .deleteFrom("traces")
        .where(
          "trace_id",
          "in",
          queries
            .selectFrom("traces")
            .select("trace_id")
            .where("started_at_ms", "<", command.pruneBeforeMs)
            .orderBy("started_at_ms")
            .limit(retentionBatchSize),
        ),
    );
    executeSqliteQuerySync(
      db,
      queries
        .deleteFrom("failures")
        .where(
          "failure_id",
          "in",
          queries
            .selectFrom("failures")
            .select("failure_id")
            .where("at_ms", "<", command.pruneBeforeMs)
            .orderBy("at_ms")
            .limit(retentionBatchSize),
        ),
    );
    return "committed";
  },
  {
    closeResource() {
      db?.close();
      db = undefined;
    },
  },
);
