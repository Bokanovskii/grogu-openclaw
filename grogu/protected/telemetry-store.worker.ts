import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { z } from "zod";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../src/infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../src/infra/node-sqlite.js";
import { runSqliteImmediateTransactionSync } from "../../src/infra/sqlite-transaction.js";
import { prepareSqliteDatabaseDirectory } from "../../src/infra/sqlite-wal-filesystem.js";
import { serveOwnedWorkerTasks } from "../../src/infra/worker-task-server.js";
import { telemetryWrite } from "./telemetry-store.js";

type Write = z.infer<typeof telemetryWrite>;
type TelemetryDatabase = {
  traces: Write["traces"][number];
  spans: Write["spans"][number];
  events: Omit<Write["events"][number], "facts"> & { facts_json: string };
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
serveOwnedWorkerTasks(
  (input) => {
    const records = telemetryWrite.parse(input);
    const database = (db ??= openTelemetryDatabase(directory));
    const queries = getNodeSqliteKysely<TelemetryDatabase>(database);
    runSqliteImmediateTransactionSync(database, () => {
      for (const trace of records.traces) {
        executeSqliteQuerySync(database, queries.insertInto("traces").values(trace));
      }
      for (const span of records.spans) {
        executeSqliteQuerySync(database, queries.insertInto("spans").values(span));
      }
      for (const { facts, ...event } of records.events) {
        executeSqliteQuerySync(
          database,
          queries.insertInto("events").values({ ...event, facts_json: JSON.stringify(facts) }),
        );
      }
    });
  },
  {
    closeResource() {
      db?.close();
      db = undefined;
    },
  },
);
