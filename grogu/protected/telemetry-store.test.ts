import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";

test("commits linked evidence to WAL and rejects a cross-trace span without a partial write", async (t) => {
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
  };
  await writer.write({ traces: [trace], spans: [span], events: [event] });
  const reader = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    assert.equal(reader.prepare("PRAGMA journal_mode").get()?.journal_mode, "wal");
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
        spans: [],
        events: [{ ...event, event_id: "mislinked", trace_id: "unrelated" }],
      }),
      /FOREIGN KEY constraint failed/,
    );
    assert.equal(reader.prepare("SELECT count(*) AS n FROM traces").get()?.n, 1);
    assert.equal(reader.prepare("SELECT count(*) AS n FROM events").get()?.n, 1);
  } finally {
    reader.close();
  }
});
