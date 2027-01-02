import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { readAdminTelemetry } from "./admin-telemetry.js";
import {
  encodeProtectedClientFailure,
  protectedApiFailure,
  protectedAppFailure,
} from "./api-response-outcomes.js";
import { telemetryCatalog } from "./telemetry-catalog.js";
import type { TelemetryWrite } from "./telemetry-contract.js";
import { publishHostFailure } from "./telemetry-failure-handoff.js";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";
import { createTraceHealthReader } from "./trace-health.js";
import { createWorkerMemoryRecorder } from "./worker-memory-telemetry.js";

test("publishes guest memory samples to System telemetry and OOM counts to Health once", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-worker-memory-"));
  const writer = createProtectedTelemetryWriter(stateDir);
  const healthReader = createTraceHealthReader(stateDir);
  t.after(async () => {
    try {
      await Promise.all([writer.close(), healthReader.close()]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const at = Date.now() - 900_000;
  const boot = {
    sampleId: randomUUID(),
    sampledAtMs: at,
    boot: true,
    anonymousBytes: 65_536,
    kernelBytes: 32_768,
    pressureSomeBasisPoints: 71,
    pressureFullBasisPoints: 12,
    oomKills: 0,
    sampleSeriesId: randomUUID(),
    openWorkspaces: 0,
    idleWorkspaces: 0,
    balloonTargetBytes: 1_073_741_824,
    hostFreeBytes: 4_294_967_296,
  };
  const periodic = {
    ...boot,
    sampleId: randomUUID(),
    sampledAtMs: at + 600_000,
    boot: false,
    oomKills: 2,
    openWorkspaces: 2,
    idleWorkspaces: 1,
  };
  await t.test("failed writes are queued once for writer replay across probes", async () => {
    let writes = 0;
    const record = createWorkerMemoryRecorder(() => {
      writes++;
      return Promise.reject(new Error("Protected telemetry write was saved for replay"));
    });
    await assert.rejects(record([boot, periodic]), /saved for replay/);
    await record([boot, periodic]);
    assert.equal(writes, 1);
  });
  const record = createWorkerMemoryRecorder(writer.write);
  const later = { ...periodic, sampleId: randomUUID(), sampledAtMs: at + 900_000 };
  await record([boot]);
  // The pending sample where the count first increased never reached the runtime.
  await record([boot, periodic]);
  const restarted = createWorkerMemoryRecorder(writer.write);
  await restarted([boot, later]);
  await restarted([boot, periodic]);
  const system = await readAdminTelemetry(
    stateDir,
    `SELECT facts_json, fields_json FROM events JOIN telemetry_catalog ON name = type
     WHERE type = 'worker.memory' ORDER BY at_ms`,
    t.signal,
  );
  assert.equal(system.failed, false, system.text);
  const { rows } = JSON.parse(system.text);
  assert.equal(rows.length, 3);
  assert.equal(JSON.parse(rows[0][0]).boot, true);
  const [facts, fields] = rows[1].map((value: string) => JSON.parse(value));
  assert.deepEqual(Object.keys(facts).toSorted(), fields.toSorted());
  assert.deepEqual(facts, {
    boot: false,
    anonymous_bytes: 65_536,
    kernel_bytes: 32_768,
    pressure_some_basis_points: 71,
    pressure_full_basis_points: 12,
    oom_kills_since_boot: 2,
    sample_series_id: boot.sampleSeriesId,
    open_workspaces: 2,
    idle_workspaces: 1,
    balloon_target_bytes: 1_073_741_824,
    host_free_bytes: 4_294_967_296,
  });
  const health = await healthReader.read({ kind: "overview", from: at - 1, to: Date.now() + 1 });
  assert.equal(health.kind, "ok");
  const { apiResponses } = health.data;
  assert.ok(apiResponses && typeof apiResponses === "object" && "hostFailures" in apiResponses);
  assert.deepEqual(structuredClone(apiResponses.hostFailures), [
    { reason: "worker_oom_kill", count: 2, lastAt: periodic.sampledAtMs },
  ]);
});

test("System telemetry shows a failed native exchange without a turn", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-native-exchange-"));
  const writer = createProtectedTelemetryWriter(stateDir);
  t.after(async () => {
    try {
      await writer.close();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const id = randomUUID();
  const at = Date.now();
  const event = {
    trace_id: id,
    event_id: id,
    span_id: null,
    type: "worker.native_exchange_failed",
    schema_version: 1,
    source: "worker",
    at_ms: at,
    recorded_at_ms: at,
    phase: "sdk-open",
    reason: null,
    http_status: null,
    facts: {
      warm_origin: "journal-refresh",
      failure: {
        operation: "native.exchange",
        refusalReason: "github_identity",
        errorClass: "native_exchange_failed",
      },
      preparation: {
        native_workspace_open_ms: 11,
        native_journal_restore_ms: 37,
        native_worker_admission_ms: 13,
        native_sdk_open_ms: 42,
      },
    },
  } satisfies TelemetryWrite["events"][number];
  await writer.write({
    traces: [
      {
        trace_id: id,
        request_id: null,
        feature: "telemetry",
        trigger: null,
        started_at_ms: at,
        ended_at_ms: at,
        outcome: "complete",
      },
    ],
    spans: [],
    events: [event],
  });
  const result = await readAdminTelemetry(
    stateDir,
    `SELECT phase, facts_json, fields_json FROM events JOIN telemetry_catalog ON name = type
     WHERE type = 'worker.native_exchange_failed'`,
    t.signal,
  );
  assert.equal(result.failed, false, result.text);
  const { rows } = JSON.parse(result.text);
  assert.equal(rows.length, 1);
  const [[phase, facts, fields]] = rows;
  assert.equal(phase, "sdk-open");
  assert.deepEqual(JSON.parse(facts), event.facts);
  assert.deepEqual(JSON.parse(fields).toSorted(), ["failure", "preparation", "warm_origin"]);
});

test("groups protected warm and automation action failures by redacted routes", () => {
  const base = "/api/protected/v1";
  for (const [requestPath, method, route] of [
    ["/chat-warm", "POST", "/chat-warm"],
    ...Object.entries({
      publication: "PUT",
      follow: "DELETE",
      notifications: "PUT",
      "how-to-check/history": "GET",
      "how-to-check/restore": "POST",
    }).map(
      ([action, verb]) =>
        [`/automations/private-id/${action}`, verb, `/automations/:automation/${action}`] as const,
    ),
    ["/automations/private-id/notifications/extra", "PUT", "/:unmatched"],
  ] as const) {
    const failure = protectedApiFailure(
      `${base}${requestPath}`,
      method,
      503,
      "operation_failed",
      2,
    );
    assert.equal(failure && "route" in failure && failure.route, `${base}${route}`, requestPath);
  }
});

test("migrates failure details and still groups crashes by location", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-crash-location-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const crash = {
    kind: "crash",
    reason: "uncaught_error",
    error: "TypeError",
    build: "dev",
  };
  const place = { file: "app-ABC_1.js", line: 9_999_999, column: 1 };
  const report = (input: object) => {
    const encoded = encodeProtectedClientFailure({ id: randomUUID(), ...input });
    assert.ok(encoded);
    assert.equal(
      Object.hasOwn(JSON.parse(Buffer.from(encoded, "base64url").toString()), "message"),
      false,
    );
    const failure = protectedAppFailure(encoded);
    assert.ok(failure);
    return failure;
  };
  const write = async (failures: TelemetryWrite["failures"]) => {
    const writer = createProtectedTelemetryWriter(stateDir);
    try {
      await writer.write({ traces: [], spans: [], events: [], failures });
    } finally {
      await writer.close();
    }
  };
  const existing = report(crash);
  await write([existing]);
  const db = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"));
  try {
    db.exec(`
      ALTER TABLE failures DROP COLUMN facts_json;
      ALTER TABLE failures ADD COLUMN field TEXT;
      ALTER TABLE failures ADD COLUMN schema_path TEXT;
      ALTER TABLE failures ADD COLUMN file TEXT;
      ALTER TABLE failures ADD COLUMN line INTEGER;
      ALTER TABLE failures ADD COLUMN "column" INTEGER;
      PRAGMA user_version=4;
    `);
    const at = existing.at_ms - 60_000;
    db.prepare(`
      INSERT INTO failures (
        failure_id, at_ms, kind, reason, count, file, line, "column", build, error
      ) VALUES ('old-crash', ?, 'crash', 'uncaught_error', 8, ?, ?, 1, 'dev', 'TypeError')
    `).run(at, place.file, place.line);
    db.prepare(`
      INSERT INTO failures (
        failure_id, at_ms, kind, reason, count, field, route, method, status, latency_ms, test_traffic
      ) VALUES ('old-http', ?, 'http', 'invalid_input', 3, 'text', '/api/protected/v1/chats',
                'POST', 400, 17, 1)
    `).run(at);
    db.prepare(`
      INSERT INTO failures (
        failure_id, at_ms, kind, reason, count, schema_path, route, method, status, build
      ) VALUES ('old-response', ?, 'response', 'invalid_json', 2, '/chat/activity/:n',
                '/api/protected/v1/chats', 'GET', 200, 'dev')
    `).run(at);
    const oldRows = db.prepare("SELECT * FROM failures ORDER BY failure_id").all();
    const selected = new Set(oldRows.map(({ failure_id }) => failure_id));
    const oldFacts = (row: (typeof oldRows)[number]) => {
      const { field, schema_path, file, line, column, ...shared } = row;
      const facts = Object.fromEntries(
        Object.entries({ field, schema_path, file, line, column }).filter(
          ([, value]) => value !== null,
        ),
      );
      return { ...shared, facts };
    };
    const writtenCrash = report({ ...crash, ...place, count: 3, message: "Not a failure fact" });
    await write([
      writtenCrash,
      report({ ...crash, ...place }),
      report({ ...crash, ...place, column: 2 }),
      report({ ...crash, file: place.file, line: place.line }),
      report({ ...crash, ...place, file: "https://example.invalid/app.js" }),
      report({ ...crash, ...place, line: "2" }),
      report({ ...crash, ...place, line: 0 }),
      report({ ...crash, ...place, line: 10_000_000 }),
      report({ ...crash, ...place, column: 1.5 }),
      report({
        kind: "connection",
        reason: "timeout",
        error: "TimeoutError",
        build: "dev",
        method: "GET",
        path: "/api/protected/v1/chats",
        ...place,
      }),
    ]);
    assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
    const rows = db.prepare("SELECT * FROM failures ORDER BY failure_id").all();
    assert.deepEqual(
      rows
        .filter(({ failure_id }) => selected.has(failure_id))
        .map(({ facts_json, ...shared }) =>
          Object.assign(shared, { facts: JSON.parse(String(facts_json)) }),
        ),
      oldRows.map(oldFacts),
    );
    assert.deepEqual(
      JSON.parse(
        String(rows.find(({ failure_id }) => failure_id === writtenCrash.failure_id)?.facts_json),
      ),
      place,
    );
    const system = await readAdminTelemetry(
      stateDir,
      `SELECT json_extract(facts_json, '$.field'), json_extract(facts_json, '$.schema_path')
       FROM failures WHERE failure_id IN ('old-http', 'old-response') ORDER BY failure_id`,
      t.signal,
    );
    assert.equal(system.failed, false, system.text);
    assert.deepEqual(JSON.parse(system.text).rows, [
      ["text", null],
      [null, "/chat/activity/:n"],
    ]);
    const reader = createTraceHealthReader(stateDir);
    try {
      const health = await reader.read({
        kind: "overview",
        from: existing.at_ms - 1,
        to: Date.now() + 1,
      });
      assert.equal(health.kind, "ok");
      const { apiResponses } = health.data;
      assert.ok(
        apiResponses && typeof apiResponses === "object" && "clientFailures" in apiResponses,
      );
      assert.ok(Array.isArray(apiResponses.clientFailures));
      assert.deepEqual(
        apiResponses.clientFailures
          .map(({ kind, file, line, column, count }) => [kind, file, line, column, count])
          .toSorted((a, b) => a[4] - b[4] || String(a[0]).localeCompare(String(b[0]))),
        [
          ["connection", undefined, undefined, undefined, 1],
          ["crash", place.file, place.line, 2, 1],
          ["crash", place.file, place.line, 1, 4],
          ["crash", undefined, undefined, undefined, 7],
        ],
      );
    } finally {
      await reader.close();
    }
  } finally {
    db.close();
  }
});

test("commits linked evidence despite invalid siblings and gives each rejected row a receipt", async (t) => {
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
  const workspaceFailure = {
    ...event,
    event_id: "workspace-open-failure",
    span_id: null,
    type: "automation.turn_failed",
    phase: "worker",
    reason: "workspace_open_failed",
    http_status: null,
    facts: { duration_ms: 13, workspace_open_diagnostic: "image-open:errno-5" },
  } satisfies TelemetryWrite["events"][number];
  const priorWorkspaceClose = {
    ...workspaceFailure,
    event_id: "prior-workspace-close",
    type: "turn.diagnostics",
    phase: null,
    reason: null,
    facts: {
      timing_event_id: "turn-timing",
      worker_start: {
        operation: "workspace.close",
        refusalReason: "workspace-scratch-retained",
        errorClass: "worker_refusal",
      },
    },
  } satisfies TelemetryWrite["events"][number];
  const modelReceipt = {
    ...event,
    event_id: "valid-model-receipt",
    span_id: null,
    type: "model.request",
    http_status: 200,
    facts: {
      request_id: "model-request",
      observation: "host_sparky_stream_error",
      failure_kind: "api",
      termination: "upstream_stream_provider_error",
      provider_error_code: "unsupported_capability",
      provider: "sparky",
      model: "test-model",
      outcome: "failed",
      work_class: null,
      usage_source: null,
      duration_ms: 13,
      queue_ms: null,
      headers_ms: null,
      first_byte_ms: null,
      first_output_ms: null,
      first_text_ms: null,
      first_reasoning_ms: null,
      input_tokens: 10,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      output_limit_stops: null,
    },
  } satisfies TelemetryWrite["events"][number];
  const toolReceipt = {
    ...event,
    event_id: "valid-tool-receipt",
    span_id: null,
    type: "tool.call",
    phase: null,
    reason: null,
    http_status: null,
    facts: {
      tool: "browser",
      status: "done",
      duration_ms: 2,
      browser_timing: {
        admit_wait_ms: 0,
        backend_ms: 2,
        script: {
          navigation_ms: 0,
          sleep_ms: 0,
          wait_ms: 1,
          read_ms: 1,
          screenshot_ms: 0,
          tab_count: 2,
        },
      },
      input_bytes: null,
      output_bytes: null,
      full_output_bytes: null,
      requested_limit: null,
      returned_count: null,
      failure_stage: null,
      fetch_outcome: null,
      native_fetch_failure_code: null,
      post_failure_code: null,
      research_failure_code: null,
    },
  } satisfies TelemetryWrite["events"][number];
  await writer.write({
    traces: [trace],
    spans: [span],
    events: [
      {
        ...modelReceipt,
        event_id: "invalid-model-receipt",
        facts: { ...modelReceipt.facts, input_tokens: 1.5 },
      },
      {
        ...toolReceipt,
        event_id: "invalid-tool-receipt",
        facts: { ...toolReceipt.facts, tool: "synthetic private tool text" },
      },
      toolReceipt,
      modelReceipt,
      {
        ...modelReceipt,
        event_id: "blocked-continuation",
        http_status: 502,
        facts: {
          ...modelReceipt.facts,
          observation: "attempt_summary",
          failure_kind: undefined,
          termination: undefined,
          provider_error_code: undefined,
          sparky_continuation_blocked: "sdk_busy",
        },
      },
      event,
      workspaceFailure,
      priorWorkspaceClose,
    ],
  });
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
    const physicalColumns = tableContract.all();
    assert.deepEqual(
      physicalColumns.map(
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
        "failures.failure_id TEXT!:1",
        "failures.at_ms INTEGER!",
        "failures.trace_id TEXT",
        "failures.kind TEXT!",
        "failures.reason TEXT!",
        "failures.route TEXT",
        "failures.method TEXT",
        "failures.status INTEGER",
        "failures.latency_ms INTEGER",
        "failures.error TEXT",
        "failures.request_id TEXT",
        "failures.build TEXT",
        "failures.count INTEGER!",
        "failures.test_traffic INTEGER",
        "failures.facts_json TEXT!",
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
    const catalogColumns = telemetryCatalog.flatMap(([kind, name, , fields]) =>
      kind === "table" && name !== "telemetry_catalog"
        ? [...fields].map((field) => `${name}.${field}`)
        : [],
    );
    assert.deepEqual(
      catalogColumns.toSorted(),
      physicalColumns.map(({ name, column }) => `${name}.${column}`).toSorted(),
      "Update telemetry-catalog.ts to cover every SQLite table and field",
    );
    for (const [kind, name, description] of telemetryCatalog) {
      assert.ok(description, `Describe the telemetry ${kind} ${name} in its contract`);
    }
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
    assert.deepEqual(
      reader
        .prepare(
          "SELECT event_id FROM events WHERE trace_id = ? AND type IN ('model.request', 'tool.call') ORDER BY event_id",
        )
        .all(trace.trace_id)
        .map(({ event_id }) => event_id),
      ["blocked-continuation", "valid-model-receipt", "valid-tool-receipt"],
    );
    const savedBrowser = reader
      .prepare(
        `SELECT json_extract(facts_json, '$.browser_timing.script') AS script
         FROM events WHERE event_id = ?`,
      )
      .get(toolReceipt.event_id);
    assert.deepEqual(
      JSON.parse(String(savedBrowser?.script)),
      toolReceipt.facts.browser_timing.script,
    );
    const toolCatalog = telemetryCatalog.find(
      ([kind, name]) => kind === "event" && name === "tool.call",
    );
    assert.match(toolCatalog?.[2] ?? "", /browser_timing\.script/u);
    const savedModel = reader
      .prepare("SELECT http_status, facts_json FROM events WHERE event_id = ?")
      .get(modelReceipt.event_id);
    assert.equal(savedModel?.http_status, 200);
    assert.deepEqual(JSON.parse(String(savedModel?.facts_json)), modelReceipt.facts);
    assert.equal(
      reader
        .prepare(
          "SELECT json_extract(facts_json, '$.sparky_continuation_blocked') AS gate FROM events WHERE event_id = 'blocked-continuation'",
        )
        .get()?.gate,
      "sdk_busy",
    );
    const savedWorkspaceFailure = reader
      .prepare("SELECT reason, facts_json FROM events WHERE event_id = ?")
      .get(workspaceFailure.event_id);
    assert.equal(savedWorkspaceFailure?.reason, workspaceFailure.reason);
    assert.deepEqual(JSON.parse(String(savedWorkspaceFailure?.facts_json)), workspaceFailure.facts);
    assert.deepEqual(
      JSON.parse(
        String(
          reader
            .prepare("SELECT facts_json FROM events WHERE event_id = ?")
            .get(priorWorkspaceClose.event_id)?.facts_json,
        ),
      ),
      priorWorkspaceClose.facts,
    );
    const invalidTrace = { ...trace, trace_id: "invalid-trace", started_at_ms: -1 };
    const invalidSpan = { ...span, span_id: "invalid-span", outcome: "not-an-outcome" as never };
    const extraFields = {
      ...event,
      event_id: "unapproved-facts",
      facts: { duration_ms: 13, raw_message: "synthetic text" },
    };
    const extraWorkerFields = {
      ...event,
      type: "turn.diagnostics",
      event_id: "invalid-diagnostic-worker",
      facts: {
        timing_event_id: "turn-timing",
        worker_start: {
          operation: "native.start",
          refusalReason: "execution-failed",
          errorClass: "guest_exchange_unconfirmed",
          message: "Synthetic private text",
        },
      },
    } as const;
    const extraIdentityFields = {
      ...event,
      type: "turn.diagnostics" as const,
      event_id: "invalid-diagnostic-identity",
      facts: {
        timing_event_id: "turn-timing",
        sdk_identity: [{ kind: "http" as const, httpStatus: 401, bodyBytes: 240 }],
      },
    };
    await writer.write({
      traces: [invalidTrace, { ...trace, trace_id: "unrelated" }],
      spans: [
        { ...span, span_id: "child", parent_span_id: "parent" },
        { ...span, span_id: "parent" },
        invalidSpan,
        { ...span, trace_id: "invalid-trace", span_id: "missing-trace" },
        { ...span, trace_id: "unrelated", span_id: "mislinked", parent_span_id: span.span_id },
      ],
      events: [
        extraFields,
        extraWorkerFields,
        extraIdentityFields,
        { ...event, event_id: "mislinked-event", span_id: "invalid-span" },
        { ...event, event_id: "valid-sibling", span_id: "child" },
      ],
    });
    const invalidEnvelope = {
      trace_id: trace.trace_id,
      traces: null as never,
      spans: [],
      events: [{ ...event, event_id: "bad-envelope-survivor" }],
    };
    await writer.write(invalidEnvelope);
    assert.equal(
      reader
        .prepare(
          "SELECT count(*) AS count FROM traces WHERE trace_id IN ('unrelated', 'invalid-trace')",
        )
        .get()?.count,
      1,
    );
    assert.equal(
      reader.prepare("SELECT parent_span_id FROM spans WHERE span_id = 'child'").get()
        ?.parent_span_id,
      "parent",
    );
    assert.equal(
      reader.prepare("SELECT count(*) AS count FROM events WHERE type = 'model.failed'").get()
        ?.count,
      3,
    );
    await writer.close();
    assert.deepEqual(
      reader
        .prepare(`
          SELECT facts_json FROM events
          WHERE type = 'telemetry.record_rejected'
          ORDER BY json_extract(facts_json, '$.recordId'), json_extract(facts_json, '$.issues[0].code')
        `)
        .all()
        .map(({ facts_json }) => JSON.parse(String(facts_json))),
      [
        { record: "batch", issues: [{ code: "invalid_type", path: ["traces"] }] },
        { record: "batch", issues: [{ code: "unrecognized_keys", path: [], keys: ["trace_id"] }] },
        {
          record: "event",
          traceId: "research-run",
          recordId: "invalid-diagnostic-identity",
          issues: [{ code: "custom", path: ["facts", "sdk_identity", 0] }],
        },
        {
          record: "event",
          traceId: "research-run",
          recordId: "invalid-diagnostic-worker",
          issues: [{ code: "custom", path: ["facts", "worker_start"] }],
        },
        {
          record: "event",
          traceId: "research-run",
          recordId: "invalid-model-receipt",
          issues: [{ code: "invalid_type", path: ["facts", "input_tokens"] }],
        },
        {
          record: "span",
          traceId: "research-run",
          recordId: "invalid-span",
          issues: [{ code: "invalid_value", path: ["outcome"] }],
        },
        {
          record: "event",
          traceId: "research-run",
          recordId: "invalid-tool-receipt",
          issues: [{ code: "invalid_format", path: ["facts", "tool"] }],
        },
        {
          record: "trace",
          traceId: "invalid-trace",
          recordId: "invalid-trace",
          issues: [{ code: "too_small", path: ["started_at_ms"] }],
        },
        {
          record: "span",
          traceId: "unrelated",
          recordId: "mislinked",
          parentId: "attempt",
          issues: [{ code: "missing_parent", path: ["parent_span_id"] }],
        },
        {
          record: "event",
          traceId: "research-run",
          recordId: "mislinked-event",
          parentId: "invalid-span",
          issues: [{ code: "missing_parent", path: ["span_id"] }],
        },
        {
          record: "span",
          traceId: "invalid-trace",
          recordId: "missing-trace",
          parentId: "invalid-trace",
          issues: [{ code: "missing_parent", path: ["trace_id"] }],
        },
        {
          record: "event",
          traceId: "research-run",
          recordId: "unapproved-facts",
          issues: [{ code: "unrecognized_keys", path: ["facts"], keys: ["raw_message"] }],
        },
      ],
    );
  } finally {
    reader.close();
  }
});

test("keeps both starts and one final outcome when an interrupted Research run resumes", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-telemetry-resume-"));
  t.after(() => rm(stateDir, { recursive: true, force: true }));
  const commit = async (
    steps: readonly (readonly [
      TelemetryWrite["traces"][number]["outcome"],
      number,
      "interrupted" | null,
    ])[],
  ) => {
    const writer = createProtectedTelemetryWriter(stateDir);
    try {
      for (const [outcome, atMs, reason] of steps) {
        await writer.write({
          traces: [
            {
              trace_id: "one-run",
              request_id: null,
              feature: "research",
              trigger: "scheduled",
              started_at_ms: 10,
              ended_at_ms: outcome === "complete" ? atMs : null,
              outcome,
            },
          ],
          spans: [],
          events: [
            {
              event_id: `transition-${atMs}`,
              trace_id: "one-run",
              span_id: null,
              at_ms: atMs,
              recorded_at_ms: atMs,
              source: "protected-automation",
              type: "automation.lifecycle",
              schema_version: 1,
              phase: null,
              reason,
              http_status: null,
              facts: { outcome },
            },
          ],
        });
        if (outcome === "interrupted" || outcome === "complete") {
          await writer.write({
            traces: [],
            spans: [],
            events: [
              {
                event_id: `turn-${atMs}`,
                trace_id: "one-run",
                span_id: null,
                at_ms: atMs,
                recorded_at_ms: atMs,
                source: "protected-turn",
                type: "turn.timing",
                schema_version: 1,
                phase: null,
                reason: null,
                http_status: null,
                facts: {
                  ending: outcome === "interrupted" ? "stopped" : "complete",
                  admission_ms: 2,
                  provider_start_host_ms: 10,
                  first_model_output_ms: null,
                  first_output_attempt: null,
                  first_visible_output_ms: null,
                  completion_ms: 20,
                  session_mode: "reopened",
                  warm_outcome: "no_lookup",
                  warm_miss_reason: null,
                },
              },
            ],
          });
        }
      }
    } finally {
      await writer.close();
    }
  };
  await commit([
    ["pending", 10, null],
    ["running", 20, null],
    ["interrupted", 30, "interrupted"],
  ]);
  const reader = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    const trace = reader.prepare(
      "SELECT outcome, started_at_ms, ended_at_ms FROM traces WHERE trace_id = ?",
    );
    assert.deepEqual(
      { ...trace.get("one-run") },
      {
        outcome: "interrupted",
        started_at_ms: 10,
        ended_at_ms: null,
      },
    );
    await commit([
      ["pending", 40, null],
      ["running", 50, null],
      ["complete", 60, null],
    ]);
    assert.deepEqual(
      { ...trace.get("one-run") },
      {
        outcome: "complete",
        started_at_ms: 10,
        ended_at_ms: 60,
      },
    );
    assert.deepEqual(
      reader
        .prepare(
          `SELECT json_extract(facts_json, '$.outcome') AS outcome, reason
         FROM events WHERE trace_id = ? AND type = 'automation.lifecycle' ORDER BY at_ms`,
        )
        .all("one-run")
        .map(({ outcome, reason }) => [outcome, reason]),
      [
        ["pending", null],
        ["running", null],
        ["interrupted", "interrupted"],
        ["pending", null],
        ["running", null],
        ["complete", null],
      ],
    );
    assert.deepEqual(
      reader
        .prepare(
          `SELECT json_extract(facts_json, '$.turn_ordinal') AS ordinal,
                  json_extract(facts_json, '$.ending') AS ending
           FROM events WHERE trace_id = ? AND type = 'turn.timing' ORDER BY at_ms`,
        )
        .all("one-run")
        .map(({ ordinal, ending }) => [ordinal, ending]),
      [
        [1, "stopped"],
        [2, "complete"],
      ],
    );
  } finally {
    reader.close();
  }
});

test("keeps live chat calls once, closes the chat at the end and interrupts chats from an earlier host", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-telemetry-live-"));
  const writer = createProtectedTelemetryWriter(stateDir);
  t.after(async () => {
    try {
      await writer.close();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const running = {
    trace_id: "live-chat",
    request_id: null,
    feature: "chat",
    trigger: "send",
    started_at_ms: 10,
    ended_at_ms: null,
    outcome: "running" as const,
  };
  const call = {
    event_id: "live-call",
    trace_id: running.trace_id,
    span_id: null,
    at_ms: 12,
    recorded_at_ms: 12,
    source: "host",
    type: "tool.call",
    schema_version: 1,
    phase: null,
    reason: null,
    http_status: null,
    facts: {
      tool: "research_topics",
      status: "done",
      duration_ms: 2,
      input_bytes: null,
      output_bytes: null,
      full_output_bytes: null,
      requested_limit: null,
      returned_count: null,
      failure_stage: null,
      fetch_outcome: null,
      native_fetch_failure_code: null,
      post_failure_code: null,
      research_failure_code: null,
    },
  } satisfies TelemetryWrite["events"][number];
  await writer.write({ traces: [running], spans: [], events: [call] });
  await writer.write({
    traces: [],
    spans: [],
    events: [
      {
        ...call,
        recorded_at_ms: 15,
        reason: "invalid_arguments",
        facts: {
          ...call.facts,
          status: "failed",
          duration_ms: 5,
          failure_stage: "host",
          action: "update",
          argument_code: "additionalProperties",
          argument_field: "unknown_field",
          argument_location: "updates.changes",
        },
      },
    ],
  });
  const finished = {
    ...running,
    request_id: "send",
    ended_at_ms: 30,
    outcome: "complete" as const,
  };
  await writer.write({ traces: [finished], spans: [], events: [] });
  await writer.write({ traces: [{ ...finished, ended_at_ms: 50 }], spans: [], events: [] });
  await writer.write({
    traces: [
      { ...running, trace_id: "earlier-host" },
      { ...running, trace_id: "this-host", started_at_ms: 25 },
    ],
    spans: [],
    events: [],
  });
  await writer.prune(40, 20);
  const reader = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"), {
    readOnly: true,
  });
  try {
    assert.deepEqual(
      reader
        .prepare(
          `SELECT recorded_at_ms,
                  json_extract(facts_json, '$.status') status,
                  json_extract(facts_json, '$.duration_ms') duration,
                  json_extract(facts_json, '$.action') action,
                  json_extract(facts_json, '$.argument_location') location
           FROM events WHERE type = 'tool.call'`,
        )
        .all()
        .map((row) => Object.assign({}, row)),
      [
        {
          recorded_at_ms: 15,
          status: "failed",
          duration: 5,
          action: "update",
          location: "updates.changes",
        },
      ],
    );
    assert.deepEqual(
      reader
        .prepare("SELECT trace_id, request_id, ended_at_ms, outcome FROM traces ORDER BY trace_id")
        .all()
        .map((row) => Object.assign({}, row)),
      [
        { trace_id: "earlier-host", request_id: null, ended_at_ms: null, outcome: "interrupted" },
        { trace_id: "live-chat", request_id: "send", ended_at_ms: 30, outcome: "complete" },
        { trace_id: "this-host", request_id: null, ended_at_ms: null, outcome: "running" },
      ],
    );
    assert.equal(
      reader
        .prepare(
          "SELECT count(*) count FROM events WHERE trace_id = 'live-chat' AND type = 'telemetry.record_rejected' AND reason = 'constraint_failed'",
        )
        .get()?.count,
      1,
    );
  } finally {
    reader.close();
  }
});

test("prunes old traces and their evidence in bounded batches from a cold writer", async () => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-telemetry-retention-"));
  const directory = path.join(stateDir, "telemetry");
  const filename = path.join(directory, "telemetry.sqlite");
  const failureLog = path.join(directory, "failed-writes.jsonl");
  let writer = createProtectedTelemetryWriter(stateDir);
  try {
    const now = Date.UTC(2026, 6, 1);
    const cutoff = Date.UTC(2026, 3, 2);
    const trace = {
      trace_id: "oldest",
      request_id: null,
      feature: "chat",
      trigger: null,
      started_at_ms: cutoff - 2,
      ended_at_ms: cutoff - 1,
      outcome: "failed" as const,
    };
    const pending = JSON.stringify({
      id: randomUUID(),
      atMs: now,
      version: "synthetic",
      reason: "admission",
      records: {
        traces: [{ ...trace, trace_id: "pending", started_at_ms: now, ended_at_ms: now }],
        spans: [],
        events: [],
      },
    });
    await mkdir(directory, { mode: 0o700 });
    await writeFile(failureLog, `${pending}\n`, { mode: 0o600 });
    await writer.prune(now, 0);
    await assert.rejects(() => stat(filename), { code: "ENOENT" });
    assert.equal(await readFile(failureLog, "utf8"), `${pending}\n`);
    const failure = protectedApiFailure(
      "/api/protected/v1/chats",
      "GET",
      503,
      "service_maintenance",
      2,
    );
    assert.ok(failure);
    const panicId = randomUUID();
    await publishHostFailure(stateDir, "worker_panic_root-mount", cutoff, panicId);
    await publishHostFailure(stateDir, "worker_panic_root-mount", cutoff, panicId);
    const storageFaultId = randomUUID();
    await publishHostFailure(stateDir, "worker_storage_ext4-error", cutoff, storageFaultId);
    await publishHostFailure(stateDir, "worker_storage_ext4-error", cutoff, storageFaultId);
    await writer.write({
      traces: [
        trace,
        ...Array.from({ length: 500 }, (_, index) => ({
          ...trace,
          trace_id: `old-${index}`,
          started_at_ms: cutoff - 1,
        })),
        {
          ...trace,
          trace_id: "boundary",
          started_at_ms: cutoff,
          ended_at_ms: cutoff,
        },
      ],
      spans: [
        {
          trace_id: trace.trace_id,
          span_id: "attempt",
          parent_span_id: null,
          kind: "model_attempt",
          provider: "sparky",
          model: "synthetic",
          operation: null,
          started_at_ms: cutoff - 2,
          ended_at_ms: cutoff - 1,
          outcome: "failed",
        },
      ],
      events: [
        {
          event_id: "oldest-failure",
          trace_id: trace.trace_id,
          span_id: "attempt",
          at_ms: cutoff - 1,
          recorded_at_ms: cutoff - 1,
          source: "worker",
          type: "model.failed",
          schema_version: 1,
          phase: "provider_request",
          reason: "overloaded",
          http_status: 503,
          facts: { duration_ms: 1 },
        },
      ],
      failures: [
        { ...failure, at_ms: cutoff - 1 },
        { ...failure, failure_id: randomUUID(), at_ms: cutoff },
      ],
    });
    await writer.ingestFailures();
    await writer.close();
    await assert.rejects(() => stat(failureLog), { code: "ENOENT" });
    await mkdir(failureLog, { mode: 0o700 });
    writer = createProtectedTelemetryWriter(stateDir);
    const reader = new DatabaseSync(filename, { readOnly: true });
    try {
      const old = reader.prepare("SELECT count(*) AS count FROM traces WHERE started_at_ms < ?");
      assert.equal(old.get(cutoff)?.count, 501);
      await assert.rejects(
        writer.prune(now, 0, () => {
          throw new Error("Synthetic storage authority lost");
        }),
        /Synthetic storage authority lost/u,
      );
      assert.equal(old.get(cutoff)?.count, 501);
      await writer.prune(now, 0);
      assert.equal(old.get(cutoff)?.count, 1);
      assert.deepEqual(
        reader
          .prepare("SELECT kind, reason, at_ms, count FROM failures ORDER BY kind, reason")
          .all()
          .map(({ kind, reason, at_ms, count }) => [kind, reason, at_ms, count]),
        [
          ["host", "worker_panic_root-mount", cutoff, 1],
          ["host", "worker_storage_ext4-error", cutoff, 1],
          ["http", "service_maintenance", cutoff, 1],
        ],
      );
      assert.equal(
        reader.prepare("SELECT 1 FROM traces WHERE trace_id = 'oldest'").get(),
        undefined,
      );
      assert.equal(
        reader.prepare("SELECT 1 FROM spans WHERE trace_id = 'oldest'").get(),
        undefined,
      );
      assert.equal(
        reader.prepare("SELECT 1 FROM events WHERE trace_id = 'oldest'").get(),
        undefined,
      );
      await writer.prune(now, 0);
      assert.equal(old.get(cutoff)?.count, 0);
      assert.ok(reader.prepare("SELECT 1 FROM traces WHERE trace_id = 'boundary'").get());
      assert.ok(reader.prepare("SELECT 1 FROM traces WHERE trace_id = 'pending'").get());
      assert.ok((await stat(failureLog)).isDirectory());
    } finally {
      reader.close();
    }
  } finally {
    try {
      await writer.close();
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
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
  const failure = protectedApiFailure(
    "/api/protected/v1/chats",
    "GET",
    503,
    "service_maintenance",
    2,
  );
  assert.ok(failure);
  db.exec("BEGIN IMMEDIATE");
  try {
    await assert.rejects(
      first.write({
        ...batch("sqlite-busy"),
        spans: [span, { ...span, span_id: "bad-replay", started_at_ms: -1 }],
        failures: [failure],
      }),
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
    db.prepare("SELECT SUM(count) AS n FROM failures WHERE failure_id = ?").get(failure.failure_id)
      ?.n,
    1,
  );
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
  db.exec(`
    ALTER TABLE failures DROP COLUMN facts_json;
    ALTER TABLE failures ADD COLUMN field TEXT;
    ALTER TABLE failures ADD COLUMN schema_path TEXT;
    ALTER TABLE failures DROP COLUMN test_traffic;
    PRAGMA user_version=2;
  `);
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
  assert.equal(db.prepare("PRAGMA user_version").get()?.user_version, 5);
  assert.equal(
    db.prepare("SELECT test_traffic FROM failures WHERE failure_id = ?").get(failure.failure_id)
      ?.test_traffic,
    null,
  );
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
      .prepare("SELECT facts_json FROM events WHERE type = 'telemetry.record_rejected'")
      .all()
      .map(({ facts_json }) => JSON.parse(String(facts_json))),
    [
      {
        record: "span",
        traceId: "sqlite-busy",
        recordId: "bad-replay",
        issues: [{ code: "too_small", path: ["started_at_ms"] }],
      },
    ],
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
