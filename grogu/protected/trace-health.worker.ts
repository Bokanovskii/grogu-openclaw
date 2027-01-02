import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isMainThread, workerData } from "node:worker_threads";
import { safeParseJson } from "@openclaw/normalization-core/json-coercion";
import { isRecord } from "@openclaw/normalization-core/record-coerce";
import { executeSqliteQuerySync, getNodeSqliteKysely } from "../../src/infra/kysely-sync.js";
import { openNodeSqliteDatabase } from "../../src/infra/node-sqlite.js";
import { runSqliteDeferredTransactionSync } from "../../src/infra/sqlite-transaction.js";
import { serveOwnedWorkerTasks } from "../../src/infra/worker-task-server.js";
import { modelAccountReconnectLabel } from "./api-response-outcomes.js";
import {
  protectedTelemetryRetentionMs,
  telemetryEvent,
  telemetrySchemaVersion,
  type TelemetryWrite,
} from "./telemetry-contract.js";
import { resolveProtectedTelemetryDatabase } from "./telemetry-store-path.js";
import { traceHealthDetail, traceHealthWindow, type HealthEvent } from "./trace-health-view.js";
import {
  traceHealthSelection,
  type TraceHealthReply,
  type TraceHealthSelection,
} from "./trace-health.js";

type StoredEvent = Omit<TelemetryWrite["events"][number], "facts" | "type"> & {
  facts_json: string;
  type: string;
};
type TraceDatabase = {
  traces: TelemetryWrite["traces"][number];
  spans: TelemetryWrite["spans"][number];
  events: StoredEvent;
};

if (isMainThread || typeof workerData !== "string" || !path.isAbsolute(workerData)) {
  throw new Error("Health reads require an owned worker and an absolute store path");
}
const directory: string = workerData;
let db: DatabaseSync | undefined;

function decodeEvents(rows: StoredEvent[]) {
  const events: HealthEvent[] = [];
  let undecodedEvents = 0;
  for (const { facts_json, ...row } of rows) {
    if (row.source === "telemetry" && row.type.startsWith("telemetry.")) {
      continue;
    }
    let facts = safeParseJson(facts_json);
    let turnOrdinal: unknown;
    if (row.type === "turn.timing" && isRecord(facts)) {
      const { turn_ordinal, ...original } = facts;
      turnOrdinal = turn_ordinal;
      facts = original;
    }
    const parsed = telemetryEvent.safeParse({ ...row, facts });
    if (!parsed.success) {
      undecodedEvents++;
    } else if (parsed.data.type === "turn.timing" && typeof turnOrdinal === "number") {
      events.push({ ...parsed.data, facts: { ...parsed.data.facts, turn_ordinal: turnOrdinal } });
    } else {
      events.push(parsed.data);
    }
  }
  return { events, undecodedEvents };
}

function read(database: DatabaseSync, selection: TraceHealthSelection): TraceHealthReply {
  const queries = getNodeSqliteKysely<TraceDatabase>(database);
  const traces = queries
    .selectFrom("traces")
    .where("feature", "not in", ["telemetry", "worker.memory"])
    .where("started_at_ms", ">=", Math.max(0, Date.now() - protectedTelemetryRetentionMs));
  const traceStart =
    executeSqliteQuerySync(
      database,
      traces.select("started_at_ms").orderBy("started_at_ms").limit(1),
    ).rows[0]?.started_at_ms ?? null;
  const timeline = queries.selectFrom("events").selectAll().orderBy("at_ms").orderBy("event_id");
  if (selection.kind === "request" || selection.kind === "run") {
    const id = selection.kind === "run" ? selection.runId : selection.requestId;
    let trace: TraceDatabase["traces"] | undefined = executeSqliteQuerySync(
      database,
      traces.selectAll().where("trace_id", "=", id),
    ).rows[0];
    if (!trace && selection.kind === "request") {
      const aliases = traces.selectAll().where("request_id", "=", id);
      const recent = aliases.orderBy("started_at_ms", "desc").orderBy("trace_id", "desc").limit(3);
      const admitted = executeSqliteQuerySync(
        database,
        recent.where("outcome", "!=", "refused"),
      ).rows;
      const candidates = admitted.length ? admitted : executeSqliteQuerySync(database, recent).rows;
      if (candidates.length > 1) {
        return { kind: "ambiguous", runIds: candidates.map(({ trace_id }) => trace_id) };
      }
      trace = candidates[0];
    }
    if (!trace) {
      return { kind: "missing" };
    }
    const { events, undecodedEvents } = decodeEvents(
      executeSqliteQuerySync(database, timeline.where("trace_id", "=", trace.trace_id)).rows,
    );
    const spans = executeSqliteQuerySync(
      database,
      queries
        .selectFrom("spans")
        .selectAll()
        .where("trace_id", "=", trace.trace_id)
        .orderBy("started_at_ms")
        .orderBy("span_id"),
    );
    return {
      kind: "ok",
      data: { ...traceHealthDetail(traceStart, trace, events, spans.rows), undecodedEvents },
    };
  }
  const window = traces
    .where("started_at_ms", ">=", selection.from)
    .where("started_at_ms", "<", selection.to);
  const ids = window.select("trace_id");
  const spanIds = executeSqliteQuerySync(
    database,
    queries.selectFrom("spans").select("trace_id").distinct().where("trace_id", "in", ids),
  );
  const { events, undecodedEvents } = decodeEvents(
    executeSqliteQuerySync(database, timeline.where("trace_id", "in", ids)).rows,
  );
  return {
    kind: "ok",
    data: {
      ...traceHealthWindow(
        selection,
        traceStart,
        executeSqliteQuerySync(
          database,
          window.selectAll().orderBy("started_at_ms", "desc").orderBy("trace_id", "desc"),
        ).rows,
        events,
        new Set(spanIds.rows.map(({ trace_id }) => trace_id)),
      ),
      undecodedEvents,
      ...(selection.kind === "overview" && {
        apiResponses: readApiResponses(database, selection.from, selection.to),
      }),
    },
  };
}

function readApiResponses(database: DatabaseSync, from: number, to: number) {
  const oldestRecordedAt =
    database.prepare("SELECT MIN(at_ms) AS at FROM failures WHERE kind != 'host'").get()?.at ??
    null;
  return {
    oldestRecordedAt,
    dropped: false,
    hostFailures: database
      .prepare(`
      SELECT reason, SUM(count) AS count, MAX(at_ms) AS lastAt
      FROM failures WHERE kind = 'host' AND at_ms >= ? AND at_ms < ?
      GROUP BY reason ORDER BY reason
    `)
      .all(from, to),
    groups: database
      .prepare(`
      SELECT method, route, status, reason, SUM(count) AS count, MAX(latency_ms) AS maxLatencyMs
      FROM failures WHERE kind = 'http' AND at_ms >= ? AND at_ms < ?
      GROUP BY method, route, status, reason ORDER BY MIN(at_ms)
    `)
      .all(from, to)
      .map((group) => {
        const reasonLabel = modelAccountReconnectLabel(group.reason);
        if (reasonLabel) {
          group.reasonLabel = reasonLabel;
        }
        return group;
      }),
    clientFailures: database
      .prepare(`
      SELECT kind, reason, method, route, status,
        json_extract(facts_json, '$.schema_path') AS schemaPath,
        error, build, request_id AS requestId,
        json_extract(facts_json, '$.file') AS file,
        json_extract(facts_json, '$.line') AS line,
        json_extract(facts_json, '$.column') AS "column",
        SUM(count) AS count, MAX(at_ms) AS lastAt
      FROM failures WHERE kind IN ('crash', 'connection', 'response', 'stream', 'send')
        AND at_ms >= ? AND at_ms < ?
      GROUP BY kind, reason, method, route, status, schemaPath, file, line, "column"
      ORDER BY MIN(at_ms)
    `)
      .all(from, to)
      .map((row) => Object.fromEntries(Object.entries(row).filter(([, value]) => value !== null))),
  };
}

serveOwnedWorkerTasks<TraceHealthReply>(
  (input) => {
    const selection = traceHealthSelection.parse(input);
    if (!db) {
      const filename = resolveProtectedTelemetryDatabase(directory, false);
      if (!filename) {
        return selection.kind === "run" || selection.kind === "request"
          ? { kind: "missing" }
          : {
              kind: "ok",
              data: {
                ...traceHealthWindow(selection, null, [], [], new Set()),
                undecodedEvents: 0,
                ...(selection.kind === "overview" && {
                  apiResponses: {
                    oldestRecordedAt: null,
                    dropped: false,
                    groups: [],
                    clientFailures: [],
                    hostFailures: [],
                  },
                }),
              },
            };
      }
      const opened = openNodeSqliteDatabase(filename, { readOnly: true, timeout: 1_000 });
      try {
        if (opened.prepare("PRAGMA user_version").get()?.user_version !== telemetrySchemaVersion) {
          // A first writer can create the file before it commits the schema.
          // Report that admission failure rather than a successful empty read.
          throw new Error("Protected telemetry schema is not ready");
        }
        db = opened;
      } catch (error) {
        opened.close();
        throw error;
      }
    }
    const database = db;
    return runSqliteDeferredTransactionSync(database, () => read(database, selection));
  },
  {
    closeResource: () => {
      db?.close();
      db = undefined;
    },
  },
);
