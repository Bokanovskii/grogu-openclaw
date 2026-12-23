import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../src/infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../src/infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../src/infra/sqlite-transaction.js";
import { prepareSqliteDatabaseDirectory } from "../../src/infra/sqlite-wal-filesystem.js";
import { serveOwnedWorkerTasks } from "../../src/infra/worker-task-server.js";
import {
  telemetryEvent,
  telemetryWorkerWrite,
  telemetryWriteEnvelope,
  type TelemetryWorkerWrite,
  type TelemetryWrite,
  type TelemetryWriteResult,
} from "./telemetry-contract.js";

type WriteDiagnostic =
  | {
      type: "telemetry.event_rejected";
      reason: "invalid_event_contract" | "event_constraint_failed";
    }
  | {
      type: "telemetry.write_failed";
      reason: "invalid_batch_contract" | "batch_constraint_failed";
    }
  | { type: "telemetry.write_committed"; reason: null }
  | { type: "telemetry.write_recovered"; reason: "admission" | "write" };

type TelemetryDatabase = {
  traces: TelemetryWrite["traces"][number];
  spans: TelemetryWrite["spans"][number];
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

function openTelemetryDatabase(directory: string): DatabaseSync {
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 });
  const owner = process.getuid?.();
  const directoryStat = fs.lstatSync(directory);
  if (
    !directoryStat.isDirectory() ||
    (directoryStat.mode & 0o077) !== 0 ||
    directoryStat.uid !== owner
  ) {
    throw new Error("Protected telemetry requires an owner-only directory");
  }
  const filename = path.join(directory, "telemetry.sqlite");
  prepareSqliteDatabaseDirectory(filename);
  for (const suffix of ["", "-wal", "-shm"]) {
    const stat = fs.lstatSync(filename + suffix, { throwIfNoEntry: false });
    if (
      stat &&
      (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) !== 0 || stat.uid !== owner)
    ) {
      throw new Error("Protected telemetry requires owner-only regular SQLite files");
    }
  }
  fs.closeSync(
    fs.openSync(
      filename,
      fs.constants.O_CREAT | fs.constants.O_NOFOLLOW | fs.constants.O_RDWR,
      0o600,
    ),
  );
  const db = openNodeSqliteDatabase(filename);
  try {
    db.exec("PRAGMA busy_timeout=1000; PRAGMA synchronous=FULL;");
    if (db.prepare("PRAGMA journal_mode=WAL").get()?.journal_mode !== "wal") {
      throw new Error("Protected telemetry requires SQLite WAL mode");
    }
    runSqliteImmediateTransactionSync(db, () => {
      const version = db.prepare("PRAGMA user_version").get()?.user_version;
      if (version === 1) {
        return;
      }
      if (version !== 0) {
        throw new Error("Unsupported protected telemetry schema version");
      }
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
        PRAGMA user_version=1;
      `);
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

function writeEvent(database: DatabaseSync, input: unknown) {
  const parsed = telemetryEvent.safeParse(input);
  if (!parsed.success) {
    recordWriteDiagnostic(
      database,
      { type: "telemetry.event_rejected", reason: "invalid_event_contract" },
      {
        traceId:
          input && typeof input === "object" && "trace_id" in input ? input.trace_id : undefined,
      },
    );
    return;
  }
  const { facts, ...event } = parsed.data;
  const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
  try {
    executeSqliteQuerySync(
      database,
      queries.insertInto("events").values({ ...event, facts_json: JSON.stringify(facts) }),
    );
  } catch (error) {
    // SQLite aborts only the statement for a foreign-key or primary-key violation.
    const code = sqliteErrorCode(error);
    if (code !== 787 && code !== 1555) {
      throw error;
    }
    recordWriteDiagnostic(
      database,
      { type: "telemetry.event_rejected", reason: "event_constraint_failed" },
      { traceId: event.trace_id },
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
  const records = telemetryWriteEnvelope.safeParse(input.records);
  const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
  try {
    if (!records.success) {
      throw new Error("Invalid protected telemetry batch");
    }
    runSqliteImmediateTransactionSync(database, () => {
      for (const trace of records.data.traces) {
        executeSqliteQuerySync(database, queries.insertInto("traces").values(trace));
      }
      for (const span of records.data.spans) {
        executeSqliteQuerySync(database, queries.insertInto("spans").values(span));
      }
      for (const rawEvent of records.data.events) {
        writeEvent(database, rawEvent);
      }
      const firstEvent = telemetryEvent.safeParse(records.data.events[0]);
      recordWriteDiagnostic(
        database,
        input.replay
          ? { type: "telemetry.write_recovered", reason: input.replay.reason }
          : { type: "telemetry.write_committed", reason: null },
        {
          id: input.id,
          traceId:
            records.data.traces[0]?.trace_id ??
            records.data.spans[0]?.trace_id ??
            (firstEvent.success ? firstEvent.data.trace_id : undefined),
          ...(input.replay && {
            facts: { failed_at_ms: input.replay.atMs, version: input.replay.version },
          }),
        },
      );
    });
    return "committed";
  } catch (error) {
    const code = sqliteErrorCode(error);
    if (records.success && (code === undefined || (code & 255) !== 19)) {
      throw error;
    }
    try {
      runSqliteImmediateTransactionSync(database, () =>
        recordWriteDiagnostic(
          database,
          {
            type: "telemetry.write_failed",
            reason: records.success ? "batch_constraint_failed" : "invalid_batch_contract",
          },
          { id: input.id },
        ),
      );
    } catch (receiptError) {
      throw new AggregateError(
        [error, receiptError],
        "Protected telemetry write failed and no failure receipt could be committed",
        { cause: receiptError },
      );
    }
    return "rejected";
  }
}

serveOwnedWorkerTasks<TelemetryWriteResult>(
  (input) =>
    writeBatch((db ??= openTelemetryDatabase(directory)), telemetryWorkerWrite.parse(input)),
  {
    closeResource() {
      db?.close();
      db = undefined;
    },
  },
);
