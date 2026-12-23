import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import type { TelemetryWrite } from "./telemetry-contract.js";
import { createProtectedTelemetryWriter } from "./telemetry-store.js";
import { createTraceHealthReader, readTraceHealthSelection } from "./trace-health.js";

type Event = TelemetryWrite["events"][number];
const start = Date.now() - 10_000;
const from = start - 100;
const to = start + 1_000;
const event = (trace_id: string, at_ms: number) => ({
  trace_id,
  at_ms,
  recorded_at_ms: at_ms,
  schema_version: 1 as const,
  source: "fixture",
  event_id: randomUUID(),
  span_id: null,
  phase: null,
  reason: null,
  http_status: null,
});
const trace = (id: string, outcome: TelemetryWrite["traces"][number]["outcome"], offset = 0) => ({
  trace_id: id,
  request_id: null,
  feature: "research",
  trigger: "scheduled",
  started_at_ms: start + offset,
  ended_at_ms: ["pending", "running", "interrupted"].includes(outcome) ? null : start + 200,
  outcome,
});
const lifecycle = (
  id: string,
  outcome: TelemetryWrite["traces"][number]["outcome"],
  atMs: number,
  reason: string | null = null,
) => ({
  ...event(id, atMs),
  type: "automation.lifecycle" as const,
  reason,
  facts: { outcome },
});
const timing = (id: string, offset: number, failed = false) => ({
  ...event(id, start + offset),
  type: "turn.timing" as const,
  facts: {
    ending: failed ? ("failed" as const) : ("complete" as const),
    admission_ms: 2,
    provider_start_host_ms: 5,
    first_model_output_ms: failed ? null : 10,
    first_output_attempt: failed ? null : 1,
    first_visible_output_ms: null,
    completion_ms: 20,
    session_mode: "fresh" as const,
    warm_outcome: failed ? ("miss" as const) : ("hit" as const),
    warm_miss_reason: failed ? ("unrecorded" as const) : null,
  },
});
const attempt = (
  turn: ReturnType<typeof timing>,
  kind: "primary" | "fallback" | "continuation",
  provider: string,
  failed: boolean,
) => ({
  ...event(turn.trace_id, turn.at_ms - 20),
  type: "model.attempt" as const,
  phase: failed ? ("provider_request" as const) : null,
  reason: failed ? ("overloaded" as const) : null,
  http_status: failed ? 503 : null,
  facts: {
    timing_event_id: turn.event_id,
    decision_order: kind === "primary" ? 1 : 2,
    attempt_number: kind === "primary" ? 1 : 2,
    kind,
    provider,
    model: "synthetic",
    report_status: "reported" as const,
    outcome: failed ? ("failed" as const) : ("completed" as const),
  },
});
function request(
  modelAttempt: ReturnType<typeof attempt>,
  observation: "attempt_summary" | "guest_model_call",
): Event {
  const failed = modelAttempt.facts.outcome === "failed";
  return {
    ...event(modelAttempt.trace_id, modelAttempt.at_ms + 15),
    type: "model.request",
    phase: modelAttempt.phase,
    reason: modelAttempt.reason,
    http_status: modelAttempt.http_status,
    facts: {
      observation,
      request_id: randomUUID(),
      attempt_id: modelAttempt.event_id,
      provider: modelAttempt.facts.provider,
      model: modelAttempt.facts.model,
      outcome: failed ? "failed" : "complete",
      work_class: null,
      usage_source: null,
      duration_ms: 15,
      queue_ms: null,
      headers_ms: null,
      first_byte_ms: null,
      first_output_ms: failed ? null : 7,
      first_text_ms: null,
      first_reasoning_ms: null,
      input_tokens: null,
      output_tokens: null,
      cache_read_tokens: null,
      cache_write_tokens: null,
      reasoning_tokens: null,
      output_limit_stops: failed ? null : 1,
    },
  };
}
const failedTool = (runId: string): Event => ({
  ...event(runId, start + 85),
  type: "tool.call",
  reason: "invalid_arguments",
  facts: {
    tool: "recent_messages",
    status: "failed",
    duration_ms: 1,
    input_bytes: null,
    output_bytes: null,
    full_output_bytes: null,
    requested_limit: null,
    returned_count: null,
    failure_stage: "host",
    fetch_outcome: null,
    native_fetch_failure_code: null,
    post_failure_code: null,
    research_failure_code: null,
    argument_code: "invalid_day",
    argument_field: "day",
  },
});

test("Health reads one current outcome per run and pages recovered evidence separately", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-trace-health-"));
  const reader = createTraceHealthReader(stateDir);
  const writer = createProtectedTelemetryWriter(stateDir);
  t.after(async () => {
    try {
      await Promise.all([reader.close(), writer.close()]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const read = async (surface: Parameters<typeof readTraceHealthSelection>[0], query = "") => {
    const selection = readTraceHealthSelection(surface, new URLSearchParams(query), to);
    assert.ok(selection);
    const reply = await reader.read(selection);
    assert.equal(reply.kind, "ok");
    // Validate the consumer-facing data, not the worker's internal projection.
    return Response.json(reply.data).json();
  };
  const window = `from=${from}&to=${to}`;
  assert.equal((await read("overview", window)).historyStartsAtMs, null);
  assert.equal((await read("overview", window)).undecodedEvents, 0);
  assert.deepEqual(await readdir(stateDir), []);
  const resumedId = randomUUID();
  const expiredId = randomUUID();
  const skippedId = randomUUID();
  const terminalId = randomUUID();
  const firstTurn = timing(resumedId, 20, true);
  const primary = attempt(firstTurn, "primary", "sparky", true);
  await writer.write({
    traces: [trace(resumedId, "interrupted"), trace(expiredId, "skipped", -91 * 86_400_000)],
    spans: [],
    events: [
      firstTurn,
      primary,
      request(primary, "attempt_summary"),
      request(primary, "guest_model_call"),
      lifecycle(resumedId, "interrupted", start + 21, "worker_lost"),
    ],
  });
  const interrupted = await read("overview", window);
  assert.equal(interrupted.counts.interrupted, 1);
  const interruptedRuns = await read("runs", `${window}&causeKey=lifecycle:worker_lost`);
  assert.equal(interruptedRuns.runs[0].runId, resumedId);
  assert.equal(interrupted.historyStartsAtMs, start);
  assert.deepEqual(await reader.read({ kind: "run", runId: expiredId }), { kind: "missing" });
  const resumedTurn = timing(resumedId, 90);
  const retry = attempt(resumedTurn, "primary", "sparky", true);
  const fallback = attempt(resumedTurn, "continuation", "github-copilot", false);
  const moreFailed = Array.from({ length: 51 }, () => randomUUID())
    .toSorted()
    .toReversed();
  await writer.write({
    traces: [
      trace(resumedId, "complete"),
      trace(skippedId, "skipped"),
      trace(terminalId, "failed"),
      ...moreFailed.map((id) => trace(id, "failed", -1)),
    ],
    spans: [],
    events: [
      resumedTurn,
      retry,
      request(retry, "attempt_summary"),
      fallback,
      request(fallback, "attempt_summary"),
      failedTool(resumedId),
      lifecycle(resumedId, "complete", start + 200),
      lifecycle(skippedId, "skipped", start + 200, "source_unchanged"),
      lifecycle(terminalId, "interrupted", start + 45, "worker_lost"),
      ...[terminalId, ...moreFailed].map((id) =>
        lifecycle(id, "failed", start + 200, "turn_failed"),
      ),
    ],
  });

  const summary = await read("overview", window);
  assert.equal(summary.counts.runs, 54);
  assert.equal(summary.counts.completed, 1);
  assert.equal(summary.counts.skipped, 1);
  assert.equal(summary.counts.failed, 52);
  assert.equal(summary.counts.interrupted, 0);
  assert.equal(summary.counts.failedModelAttemptsInRecoveredRuns, 2);
  assert.equal(summary.counts.failedToolCallsInRecoveredRuns, 1);
  assert.deepEqual(summary.warmWorkers, {
    hits: 1,
    joins: 0,
    misses: 1,
    noLookup: 0,
    missReasons: [{ reason: "unrecorded", count: 1 }],
  });
  const sparky = await read("breakdown", `${window}&modelKey=sparky%2Fsynthetic`);
  assert.equal(sparky.model.requests.count, 2);
  assert.equal(sparky.model.requests.outputLimitStops, null);
  assert.equal(sparky.model.requests.latency.firstOutput.p50Ms, null);
  assert.equal(sparky.model.requests.latency.firstOutput.missingCount, 2);
  assert.equal(sparky.counts.runs, 1);
  assert.equal(sparky.fallbacks[0].to.key, "github-copilot/synthetic");
  assert.equal(sparky.causes.length, 0);
  assert.deepEqual(
    sparky.recoveredCauses.map(
      ({
        kind,
        runCount,
        recordCount,
      }: {
        kind: string;
        runCount: number;
        recordCount: number;
      }) => [kind, runCount, recordCount],
    ),
    [
      ["tool", 1, 1],
      ["model", 1, 2],
    ],
  );
  const recoveredCauseKey = sparky.recoveredCauses[0].key;
  const recovered = await read(
    "runs",
    `${window}&recoveredCauseKey=${encodeURIComponent(recoveredCauseKey)}`,
  );
  assert.equal(recovered.recoveredCauseKey, recoveredCauseKey);
  assert.equal(recovered.runs[0].runId, resumedId);
  const detail = await read("operator", `runId=${resumedId}`);
  assert.deepEqual(
    detail.events
      .filter(({ type }: { type: string }) => type === "turn.timing")
      .map(({ facts }: { facts: { turn_ordinal: number } }) => facts.turn_ordinal),
    [1, 2],
  );
  const first = await read("runs", `${window}&causeKey=lifecycle:turn_failed`);
  const next = await read(
    "runs",
    `${window}&causeKey=lifecycle:turn_failed&cursor=${first.nextCursor}`,
  );
  const runIds = (page: typeof first) => page.runs.map(({ runId }: { runId: string }) => runId);
  assert.deepEqual([...runIds(first), ...runIds(next)], [terminalId, ...moreFailed]);
  assert.equal(next.nextCursor, null);
  assert.equal(
    readTraceHealthSelection("runs", new URLSearchParams(`causeKey=a&recoveredCauseKey=b`), to),
    undefined,
  );
  assert.equal(readTraceHealthSelection("runs", new URLSearchParams(window), to), undefined);

  // Simulate an event persisted by a writer with a different schema.
  using db = new DatabaseSync(path.join(stateDir, "telemetry", "telemetry.sqlite"));
  db.prepare("UPDATE events SET facts_json = '{}' WHERE event_id = ?").run(primary.event_id);
  const updatedOverview = await read("overview", window);
  assert.equal(updatedOverview.undecodedEvents, 1);
  assert.equal(updatedOverview.counts.completed, 1);
  const updatedDetail = await read("operator", `runId=${resumedId}`);
  assert.equal(updatedDetail.undecodedEvents, 1);
  assert.equal(updatedDetail.run.outcome, "completed");
  assert.ok(updatedDetail.events.some(({ id }: { id: string }) => id === fallback.event_id));
  assert.ok(updatedDetail.events.every(({ id }: { id: string }) => id !== primary.event_id));
});

test("Health shows a running chat's live calls and closes it as host_stopped after a restart", async (t) => {
  const stateDir = await mkdtemp(path.join(os.tmpdir(), "alcove-trace-health-live-"));
  const reader = createTraceHealthReader(stateDir);
  const writer = createProtectedTelemetryWriter(stateDir);
  t.after(async () => {
    try {
      await Promise.all([reader.close(), writer.close()]);
    } finally {
      await rm(stateDir, { recursive: true, force: true });
    }
  });
  const read = async (surface: Parameters<typeof readTraceHealthSelection>[0], query: string) => {
    const selection = readTraceHealthSelection(surface, new URLSearchParams(query), to);
    assert.ok(selection);
    const reply = await reader.read(selection);
    assert.equal(reply.kind, "ok");
    return Response.json(reply.data).json();
  };
  const chatId = randomUUID();
  const call = failedTool(chatId);
  await writer.write({
    traces: [{ ...trace(chatId, "running"), feature: "chat", trigger: "send" }],
    spans: [],
    events: [call],
  });
  const live = await read("operator", `runId=${chatId}`);
  assert.equal(live.run.outcome, "running");
  assert.equal(live.run.lastActivityAtMs, call.recorded_at_ms);
  assert.deepEqual(
    live.events.map(({ id }: { id: string }) => id),
    [call.event_id],
  );

  await writer.prune(to, start + 1);
  const stopped = await read("runs", `from=${from}&to=${to}&causeKey=lifecycle:host_stopped`);
  assert.deepEqual(
    stopped.runs.map(({ runId, outcome }: { runId: string; outcome: string }) => [runId, outcome]),
    [[chatId, "interrupted"]],
  );
});
