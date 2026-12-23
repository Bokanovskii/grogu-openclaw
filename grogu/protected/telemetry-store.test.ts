import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TelemetryWrite } from "./telemetry-contract.js";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";

test("commits linked evidence and records rejected events and rolled-back batches", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-telemetry-"));
  const writer = createProtectedTelemetryWriter(stateDir);
  t.after(async () => {
    try {
      await writer.close();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const trace = {
    trace_id: "research-run",
    request_id: "send",
    feature: "research",
    trigger: "scheduled",
    started_at_ms: 10,
    ended_at_ms: 25,
    outcome: "failed" as const,
  };
  const span = {
    trace_id: trace.trace_id,
    span_id: "attempt",
    parent_span_id: null,
    kind: "model_attempt",
    provider: "sparky",
    model: "test-model",
    operation: null,
    started_at_ms: 11,
    ended_at_ms: 24,
    outcome: "failed" as const,
  };
  const event = {
    event_id: "provider-refusal",
    trace_id: trace.trace_id,
    span_id: span.span_id,
    at_ms: 24,
    recorded_at_ms: 25,
    source: "worker",
    type: "model.failed",
    schema_version: 1,
    phase: "provider_request",
    reason: "overloaded",
    http_status: 503,
    facts: { duration_ms: 13 },
  } satisfies TelemetryWrite["events"][number];
  await writer.write({ traces: [trace], spans: [span], events: [event] });
  const reader = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(reader.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
    const tableContract = reader.prepare(`
      SELECT s.name AS name, p.name AS column, p.type AS type, p."notnull" AS required, p.pk AS key
      FROM sqlite_schema s CROSS JOIN pragma_table_info(s.name) p
      WHERE s.type = 'table' AND s.name NOT LIKE 'sqlite_%'
      ORDER BY s.name, p.cid
    `);
    assert.deepEqual(
      tableContract
        .all()
        .map(
          ({ name, column, type, required, key }) =>
            `${name}.${column} ${type}${required ? "!" : ""}${key ? `:${key}` : ""}`,
        ),
      [
        "events.event_id TEXT!:1",
        "events.trace_id TEXT!",
        "events.span_id TEXT",
        "events.at_ms INTEGER!",
        "events.recorded_at_ms INTEGER!",
        "events.source TEXT!",
        "events.type TEXT!",
        "events.schema_version INTEGER!",
        "events.phase TEXT",
        "events.reason TEXT",
        "events.http_status INTEGER",
        "events.facts_json TEXT!",
        "spans.trace_id TEXT!:1",
        "spans.span_id TEXT!:2",
        "spans.parent_span_id TEXT",
        "spans.kind TEXT!",
        "spans.provider TEXT",
        "spans.model TEXT",
        "spans.operation TEXT",
        "spans.started_at_ms INTEGER",
        "spans.ended_at_ms INTEGER",
        "spans.outcome TEXT!",
        "traces.trace_id TEXT!:1",
        "traces.request_id TEXT",
        "traces.feature TEXT!",
        "traces.trigger TEXT",
        "traces.started_at_ms INTEGER!",
        "traces.ended_at_ms INTEGER",
        "traces.outcome TEXT!",
      ],
    );
    const observed = reader
      .prepare(`
        SELECT t.feature, s.provider, e.http_status, json_extract(e.facts_json, '$.duration_ms') duration
        FROM traces t JOIN events e USING (trace_id)
        JOIN spans s ON (s.trace_id, s.span_id) = (e.trace_id, e.span_id)
        WHERE t.request_id = ?
      `)
      .get("send");
    assert.ok(observed);
    assert.deepEqual(
      { ...observed },
      {
        feature: "research",
        provider: "sparky",
        http_status: 503,
        duration: 13,
      },
    );
    await assert.rejects(
      writer.write({
        traces: [{ ...trace, trace_id: "unrelated" }],
        spans: [
          { ...span, trace_id: "unrelated", span_id: "mislinked", parent_span_id: span.span_id },
        ],
        events: [],
      }),
      /batch was rejected; failure receipt committed/,
    );
    const extraFields = {
      ...event,
      event_id: "unapproved-facts",
      facts: { duration_ms: 13, raw_message: "synthetic text" },
    };
    await writer.write({
      traces: [],
      spans: [],
      events: [
        extraFields,
        { ...event, event_id: "mislinked-event", span_id: "absent" },
        { ...event, event_id: "valid-sibling" },
      ],
    });
    assert.equal(
      reader.prepare("SELECT 1 FROM traces WHERE trace_id = 'unrelated'").get(),
      undefined,
    );
    await writer.close();
    assert.deepEqual(
      reader
        .prepare(`
          SELECT t.feature, e.type, e.reason, e.facts_json
          FROM events e JOIN traces t USING (trace_id)
          WHERE e.type <> 'telemetry.write_committed'
          ORDER BY type, reason, event_id
        `)
        .all()
        .map(({ feature, type, reason, facts_json }) => [feature, type, reason, facts_json]),
      [
        ["research", "model.failed", "overloaded", '{"duration_ms":13}'],
        ["research", "model.failed", "overloaded", '{"duration_ms":13}'],
        ["research", "telemetry.event_rejected", "event_constraint_failed", "{}"],
        ["research", "telemetry.event_rejected", "invalid_event_contract", "{}"],
        ["telemetry", "telemetry.write_failed", "batch_constraint_failed", "{}"],
      ],
    );
  } finally {
    reader.close();
  }
});

test("replays writes that could not reach SQLite and does not duplicate them after a missed cleanup", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-telemetry-replay-"));
  const directory = path.join(stateDir, "telemetry");
  const log = path.join(directory, "failed-writes.jsonl");
  const unreadable = path.join(directory, "failed-writes-unreadable.jsonl");
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const batch = (id: string): TelemetryWrite => ({
    traces: [
      {
        trace_id: id,
        request_id: null,
        feature: "chat",
        trigger: "send",
        started_at_ms: 10,
        ended_at_ms: 20,
        outcome: "complete",
      },
    ],
    spans: [],
    events: [],
  });
  const first = createProtectedTelemetryWriter(stateDir);
  t.after(() => first.close());
  await first.write(batch("seed"));
  const db = new DatabaseSync(path.join(directory, "telemetry.sqlite"));
  t.after(() => db.close());
  const span: TelemetryWrite["spans"][number] = {
    trace_id: "sqlite-busy",
    span_id: "provider-attempt",
    parent_span_id: null,
    kind: "model_attempt",
    provider: "sparky",
    model: "test-model",
    operation: null,
    started_at_ms: 10,
    ended_at_ms: 20,
    outcome: "failed",
  };
  db.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(
      first.write({ ...batch("sqlite-busy"), spans: [span] }),
      /saved for replay/,
    );
  } finally {
    db.exec("ROLLBACK");
  }
  const sqlitePending = await readFile(log);
  await first.write({
    ...batch("after-busy"),
    events: [
      {
        event_id: "dependent-event",
        trace_id: span.trace_id,
        span_id: span.span_id,
        at_ms: 20,
        recorded_at_ms: 25,
        source: "worker",
        type: "model.failed",
        schema_version: 1,
        phase: "provider_request",
        reason: "overloaded",
        http_status: 503,
        facts: { duration_ms: 10 },
      },
    ],
  });
  await first.close();
  await assert.rejects(stat(log), { code: "ENOENT" });
  assert.equal(
    db.prepare("SELECT reason FROM events WHERE event_id = 'dependent-event'").get()?.reason,
    "overloaded",
  );
  await assert.rejects(first.write(batch("worker-unavailable")), /saved for replay/);
  const pending = await readFile(log);
  const recovered = createProtectedTelemetryWriter(stateDir);
  t.after(() => recovered.close());
  await recovered.write(batch("next-success"));
  await recovered.close();
  await assert.rejects(stat(log), { code: "ENOENT" });

  const closing = createProtectedTelemetryWriter(stateDir);
  t.after(() => closing.close());
  await closing.write(batch("before-shutdown"));
  db.exec("BEGIN IMMEDIATE");
  let shutdownPending: Buffer;
  try {
    const result = assert.rejects(closing.write(batch("during-shutdown")), /saved for replay/);
    await closing.close();
    shutdownPending = await readFile(log);
    await result;
  } finally {
    db.exec("ROLLBACK");
  }

  // Restore pre-cleanup bytes and a partial append left by an interrupted writer.
  const tornLine = '{"id":"interrupted';
  await writeFile(
    log,
    Buffer.concat([sqlitePending, Buffer.from(`${tornLine}\n`), pending, shutdownPending]),
    { mode: 0o600 },
  );
  const restarted = createProtectedTelemetryWriter(stateDir);
  t.after(() => restarted.close());
  await restarted.write(batch("after-torn"));
  await restarted.close();
  await assert.rejects(stat(log), { code: "ENOENT" });
  assert.deepEqual(
    (await readFile(unreadable, "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line)),
    [tornLine],
  );
  assert.equal(
    db.prepare("SELECT outcome FROM traces WHERE trace_id = 'after-torn'").get()?.outcome,
    "complete",
  );
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM events WHERE type = 'telemetry.write_failed'").get()?.n,
    0,
  );
  assert.deepEqual(
    db
      .prepare(`
      SELECT traces.trace_id, events.reason
      FROM traces JOIN events USING (trace_id)
      WHERE events.type = 'telemetry.write_recovered'
      ORDER BY traces.trace_id
    `)
      .all()
      .map(({ trace_id, reason }) => [trace_id, reason]),
    [
      ["during-shutdown", "write"],
      ["sqlite-busy", "write"],
      ["worker-unavailable", "admission"],
    ],
  );
});
