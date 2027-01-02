import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";
import { test, type TestContext } from "node:test";
import { waitForDiagnosticEventsDrained } from "../../src/infra/diagnostic-events.js";
import { trackWorkerRequest } from "../../src/infra/worker-request-diagnostics.js";
import { protectedToolCallLimit } from "../../src/state/protected-tool-telemetry.js";
import { AutomationHostToolsFailed } from "./automation-run-tools.js";
import { messagesWindowProblem } from "./main-connector-tools/contract.js";
import { MemberWorkerFailure, nativeWorkerStartFailure } from "./member-worker-contract.js";
import { processLoadNotes } from "./process-load.js";
import { telemetryCatalog } from "./telemetry-catalog.js";
import { telemetryEvent } from "./telemetry-contract.js";
import { projectHostToolResult } from "./tool-outcomes.js";
import { turnErrorIssue } from "./turn-diagnostics.js";
import { createProtectedTurnTiming, type ModelRequestFacts } from "./turn-timing.js";

function finishedRecord(
  t: TestContext,
  report: (timing: ReturnType<typeof createProtectedTurnTiming>) => void,
) {
  const lines: unknown[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    lines.push(args[1]);
  });
  const timing = createProtectedTurnTiming(performance.now());
  report(timing);
  timing.finish("complete");
  return JSON.parse(String(lines[0])) as Record<string, unknown>;
}

test("workspace storage exhaustion keeps its refusal reason in startup telemetry", () => {
  const failure = new MemberWorkerFailure(
    "storage-full",
    "workspace.open",
    undefined,
    undefined,
    "admission:scratch-reserve",
  );
  assert.deepEqual(nativeWorkerStartFailure(failure, { step: "workspace.open" }), {
    operation: "workspace.open",
    refusalReason: "storage-full",
    errorClass: "worker_refusal",
    workspaceOpenDiagnostic: "admission:scratch-reserve",
  });
});

test("an automation fails only when every host invocation has a confirmed Alcove fault", () => {
  type Calls = ReturnType<typeof createProtectedTurnTiming>["toolCalls"];
  const exception = { errorClass: "Error", reason: "unknown", code: "unexpected_error" } as const;
  const summarize = (calls: (tools: Calls) => void) => {
    const { toolCalls } = createProtectedTurnTiming(performance.now());
    toolCalls.retainForTrace();
    calls(toolCalls);
    return toolCalls.automationHostToolFailureSummary();
  };
  function record(
    tools: Calls,
    id: string,
    fault?: {
      errorClass: Parameters<Calls["noteHostFailure"]>[1]["errorClass"];
      reason: NonNullable<Parameters<Calls["finish"]>[1]["toolFailure"]>["reason"];
      code: string;
      httpStatus?: number;
    },
  ) {
    tools.start(id, "search_messages");
    tools.noteHostInvocation(id, {});
    if (fault) {
      tools.noteHostFailure(id, {
        operation: "search_messages",
        errorClass: fault.errorClass,
        code: fault.code,
        exception: { httpStatus: fault.httpStatus },
      });
      tools.note(id, {
        failure: "tool_error",
        toolFailure: { stage: "host", errorClass: fault.errorClass, reason: fault.reason },
      });
    }
    // The SDK receives a normal text reply even when the host reports a failure.
    tools.finish(id, { status: "done" });
  }
  const onlyFaults = summarize((tools) => {
    record(tools, "one", exception);
    record(tools, "two", exception);
  });
  assert.ok(onlyFaults);
  const failure = new AutomationHostToolsFailed(onlyFaults);
  assert.equal(failure.code, "turn_failed");
  assert.deepEqual(turnErrorIssue(failure, "stream"), {
    phase: "tool",
    reason: "tool_error",
    summary: "All tool calls failed inside Alcove.",
  });
  assert.equal(
    summarize((tools) =>
      record(tools, "closed", {
        ...exception,
        reason: "interrupted",
        code: "async_work_scope_closed",
      }),
    ),
    "All tool calls failed because Alcove closed the run's tool access.",
  );
  assert.equal(
    summarize((tools) => {
      record(tools, "fault", exception);
      record(tools, "empty");
      tools.noteResultOutcome("empty", "empty");
    }),
    undefined,
  );
  for (const refusal of [
    { errorClass: "ToolInputError", reason: "invalid_arguments", code: "tool_input_rejected" },
    { ...exception, httpStatus: 409 },
    { ...exception, code: "sqlite_outcome_unknown" },
    { ...exception, code: "artifact_write_unconfirmed" },
    { ...exception, reason: "interrupted", code: "tool_interrupted" },
  ] as const) {
    assert.equal(
      summarize((tools) => record(tools, "refusal", refusal)),
      undefined,
      refusal.code,
    );
  }
  assert.equal(
    summarize(() => {}),
    undefined,
  );
});

const request = (facts: Partial<ModelRequestFacts>): ModelRequestFacts => ({
  wallDurationMs: null,
  timeToFirstOutputMs: null,
  timeToFirstTextMs: null,
  inputTokens: null,
  outputTokens: null,
  cacheReadTokens: null,
  reasoningTokens: null,
  ...facts,
});

test("turn facts use one entry clock and identify the attempt that emitted the first model output", (t) => {
  t.mock.method(console, "info", () => {});
  const timing = createProtectedTurnTiming(performance.now() - 10_000);
  timing.mark("admissionMs");
  timing.at("nativeHotLookupStarted");
  timing.at("nativeHotMissNoLease");
  timing.at("nativeHotMissNoLeaseCapacity");
  timing.warmOrigin("after-claim");
  timing.warmWorkerFailure({
    operation: "workspace.open",
    refusalReason: "capacity",
    errorClass: "worker_refusal",
    workspaceOpenDiagnostic: "admission:workspace-custody",
  });
  timing.nativeSessionOpened("reopened");
  timing.mark("providerRequestStartMs");
  timing.mark("firstProviderOutputMs", 2);
  timing.mark("firstProviderOutputMs", 3);
  timing.mark("firstClientVisibleOutputMs");
  timing.finish("complete");
  const facts = timing.turnTiming("complete", true);
  assert.partialDeepStrictEqual(facts, {
    first_output_attempt: 2,
    session_mode: "reopened",
    warm_outcome: "miss",
    warm_miss_reason: "nativeHotMissNoLeaseCapacity",
    warm_origin: "after-claim",
    warm_capacity_phase: "custody",
  });
  const marks = [
    facts.admission_ms,
    facts.provider_start_host_ms,
    facts.first_model_output_ms,
    facts.first_visible_output_ms,
    facts.completion_ms,
  ];
  const observed = marks.filter((mark) => mark !== null);
  assert.equal(observed.length, marks.length);
  assert.ok(observed.every((mark) => mark >= 10_000));
  assert.deepEqual(
    observed,
    observed.toSorted((a, b) => a - b),
  );

  const finalOnly = createProtectedTurnTiming(performance.now());
  finalOnly.mark("firstProviderOutputMs");
  assert.partialDeepStrictEqual(finalOnly.turnTiming("complete", false), {
    first_model_output_ms: null,
    first_output_attempt: null,
    first_visible_output_ms: null,
    warm_outcome: "no_lookup",
  });
});

test("a stopped turn records a worker lookup that was still pending", () => {
  const startedAt = performance.now();
  const timing = createProtectedTurnTiming(startedAt);
  timing.at("nativeHotLookupStarted", startedAt + 1);
  timing.at("nativeHotLookupPending", startedAt + 2);

  assert.partialDeepStrictEqual(timing.turnTiming("stopped", true), {
    warm_outcome: "miss",
    warm_miss_reason: "nativeHotMissPending",
  });
});

test("turn facts distinguish a late app hint from an earlier hint that is still opening", () => {
  const startedAt = performance.now();
  for (const [offset, expected] of [
    [-1, "before_send"],
    [1, "after_send"],
  ] as const) {
    const timing = createProtectedTurnTiming(startedAt);
    timing.at("nativeHotLookupStarted", startedAt + 2);
    timing.at("nativeHotLookupPending", startedAt + 2);
    timing.warmOrigin("app-hint", startedAt + offset);
    timing.at("nativeHotClaimed", startedAt + 3);
    assert.partialDeepStrictEqual(timing.turnTiming("complete", true), {
      warm_outcome: "join",
      warm_origin: "app-hint",
      warm_hint_timing: expected,
    });
  }
});

test("System telemetry separates retry lookup, guest reasoning, host text, and finish", async () => {
  const startedAt = performance.now() - 300;
  const timing = createProtectedTurnTiming(startedAt);
  await timing.admissionStep("turnRequestLookup", async () => false);
  timing.nativeSdk(
    {
      status: "boundaries",
      sendMs: 0,
      sdkSendStartMs: 20,
      modelSettingsMs: 12,
      toolBindingMs: 3,
      firstPublicDeltaMs: 70,
      firstPublicReasoningMs: 70,
      firstPublicTextMs: 100,
      spans: [],
    },
    "github-copilot",
    "claude-sonnet-5.6",
  );
  timing.at("nativeHotLookupStarted", startedAt + 5);
  timing.at("nativeWorkspaceQueued", startedAt + 10);
  timing.at("nativeWorkspaceDequeued", startedAt + 12);
  timing.at("nativeWorkspaceOpenDispatched", startedAt + 16);
  timing.at("nativeWorkspaceReady", startedAt + 30);
  timing.at("nativeStartAccepted", startedAt + 35);
  timing.at("nativeJournalRestoreStarted", startedAt + 38);
  timing.at("nativeJournalRestoreSettled", startedAt + 60);
  timing.at("nativeWorkerReady", startedAt + 64);
  timing.at("nativeSdkOpenExchangeStarted", startedAt + 65);
  timing.at("nativeSdkReady", startedAt + 83);
  timing.at("firstReasoning", startedAt + 130);
  timing.at("firstReplyDelta", startedAt + 160);
  timing.at("replyLastDelta", startedAt + 200);
  timing.at("journalPublishStarted", startedAt + 215);
  timing.at("journalPublishSettled", startedAt + 245);
  timing.at("resultRead", startedAt + 250);
  timing.at("doneSent", startedAt + 275);
  timing.note("replyEndToDoneMs", 75);
  timing.note("photoOriginalBytes", 12_000_000);
  timing.note("photoModelBytes", 1_800_000);
  timing.note("photoPrepareMs", 156);
  timing.note("journalBytes", 116_000_128);
  timing.note("journalScratchBytes", 268_435_456);
  timing.note("journalLimitBytes", 220_200_960);
  timing.note("finishArtifactScanMs", 2);
  timing.note("outcomeSaveMs", 19);
  const saveChecks = {
    seal_check_ms: 1,
    stored_prefix_check_ms: 2,
    record_read_ms: 3,
    projection_ms: 4,
    access_check_ms: 5,
  };
  const staging = {
    elapsed_ms: 15,
    worker_read_ms: 3,
    chunk_write_ms: 4,
    chunk_hash_ms: 1,
    flush_ms: 2,
    worker_bytes: 20,
    prior_format: "chunked",
    shared_prefix: true,
  } as const;
  timing.noteJournalSave("first_message", {
    ...saveChecks,
    journal_bytes: 100,
    written_bytes: 100,
    verification: "whole",
    reason: "first_message",
  });
  timing.noteJournalSave("reply", {
    ...saveChecks,
    staging,
    journal_bytes: 170,
    written_bytes: 170,
    verification: "append",
  });

  const event = telemetryEvent.parse({
    type: "turn.timing",
    schema_version: 1,
    event_id: "stream-timing",
    trace_id: "stream-trace",
    recorded_at_ms: 1000,
    at_ms: 1000,
    span_id: null,
    source: "protected-turn",
    phase: null,
    reason: null,
    http_status: null,
    facts: timing.turnTiming("complete", true),
  });
  const expected = {
    worker_queue_wait_ms: 59,
    native_workspace_fifo_ms: 2,
    native_workspace_open_ms: 14,
    native_journal_restore_ms: 22,
    native_worker_admission_ms: 4,
    native_sdk_open_ms: 18,
    first_reasoning_host_ms: 130,
    first_text_host_ms: 160,
    first_reasoning_guest_ms: 50,
    first_text_guest_ms: 80,
    sdk_model_settings_ms: 12,
    sdk_tool_binding_ms: 3,
    last_text_to_done_ms: 75,
    photo_original_bytes: 12_000_000,
    photo_model_bytes: 1_800_000,
    photo_prepare_ms: 156,
    journal_bytes: 116_000_128,
    journal_scratch_bytes: 268_435_456,
    journal_limit_bytes: 220_200_960,
    journal_publish_ms: 30,
    journal_first_message_save: {
      ...saveChecks,
      journal_bytes: 100,
      written_bytes: 100,
      verification: "whole",
      reason: "first_message",
    },
    journal_reply_save: {
      ...saveChecks,
      staging,
      journal_bytes: 170,
      written_bytes: 170,
      verification: "append",
    },
    journal_publish_to_result_ms: 5,
    finish_artifact_scan_ms: 2,
    outcome_save_ms: 19,
    result_to_done_ms: 25,
  };
  assert.equal(event.type, "turn.timing");
  assert.partialDeepStrictEqual(event.facts, expected);
  assert.equal(typeof event.facts.turn_request_lookup_ms, "number");
  const fields: readonly string[] | undefined = telemetryCatalog.find(
    ([kind, name]) => kind === "event" && name === "turn.timing",
  )?.[3];
  assert.ok(Object.keys(expected).every((key) => fields?.includes(key)));
  assert.ok(fields?.includes("turn_request_lookup_ms"));
  const failed = createProtectedTurnTiming(startedAt);
  failed.noteJournalReplySuffixRefusal("suffix_prior_user_reference");
  assert.partialDeepStrictEqual(
    telemetryEvent.parse({ ...event, facts: failed.turnTiming("failed", true) }).facts,
    { journal_reply_suffix_refusal: "suffix_prior_user_reference" },
  );
  const historical = telemetryEvent.parse({
    ...event,
    facts: {
      ...event.facts,
      journal_reply_save: {
        ...expected.journal_reply_save,
        verification: "whole",
        reason: "unsupported_suffix",
      },
    },
  });
  assert.partialDeepStrictEqual(historical.facts, {
    journal_reply_save: { reason: "unsupported_suffix" },
  });
  assert.ok(fields?.includes("journal_scratch_refusal"));
  const unobserved = createProtectedTurnTiming(startedAt).turnTiming("failed", false);
  assert.ok(Object.keys(expected).every((key) => Reflect.get(unobserved, key) === undefined));
  assert.equal(unobserved.turn_request_lookup_ms, undefined);
});

test("the Send trace keeps tool receipts beyond the legacy limit and records an upstream gap", () => {
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  for (let index = 0; index < protectedToolCallLimit; index++) {
    timing.toolCalls.start(`fetch-${index}`, "web_fetch");
    timing.toolCalls.finish(`fetch-${index}`, { status: "done" });
  }
  timing.toolCalls.start("last", "web_fetch");
  timing.toolCalls.note("last", { operation: "private_input" });
  timing.toolCalls.finish("last", {
    status: "failed",
    failure: "http_error",
    httpStatus: 503,
    durationMs: 42,
    hostFailureDetail: "synthetic internal details",
  });
  const legacy = timing.toolCalls.snapshot();
  assert.equal(legacy?.calls.length, protectedToolCallLimit);
  assert.equal(legacy.truncated, true);

  const complete = timing.qualificationSpans("send").toolEvents;
  assert.equal(complete.length, protectedToolCallLimit + 1);
  const last = complete.at(-1);
  assert.ok(last?.type === "tool.call");
  assert.equal(last.trace_id, "send");
  assert.equal(last.facts.status, "failed");
  assert.equal(last.facts.duration_ms, 42);
  assert.equal(last.http_status, 503);
  assert.doesNotMatch(JSON.stringify(last), /private_input|synthetic internal details/u);

  timing.toolCalls.truncate();
  const gap = timing.qualificationSpans("send").toolEvents.at(-1);
  assert.equal(gap?.type, "tool.capture_incomplete");
  assert.equal(gap.reason, "upstream_truncation");
});

test("native host dispatch records wait from the first start without marking guest calls", (t) => {
  let now = 1_000;
  t.mock.method(performance, "now", () => now);
  const timing = createProtectedTurnTiming(now);
  timing.toolCalls.retainForTrace();
  timing.toolCalls.start("host", "sessions_list");
  timing.toolCalls.start("guest", "web_fetch");
  now = 3_400;
  timing.toolCalls.start("host", "sessions_list", 10);
  timing.toolCalls.noteHostDispatch("host", now);
  for (const id of ["host", "guest"]) {
    timing.toolCalls.finish(id, { status: "done" });
  }
  const [host, guest] = timing
    .qualificationSpans("send")
    .toolEvents.map((row) => telemetryEvent.parse(row));
  assert.equal(host?.type, "tool.call");
  assert.equal(host.facts.dispatch_wait_ms, 2_400);
  assert.equal(guest?.type, "tool.call");
  assert.equal(guest.facts.dispatch_wait_ms, undefined);
});

test("connector tool events keep exact reader reasons without recording error text", () => {
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  for (const [tool, stage, code] of [
    ["search_messages", "reader-not-ready", "unexpected_error"],
    ["gmail_read_thread", "read-failed", "gmail-read-http-403"],
    ["gmail_read_thread", undefined, "gmail-invalid-request"],
    ["gmail_read_thread", "read-failed", "gmail-read-invalid-approval"],
    ["gmail_read_thread", "read-failed", "gmail-read-authorization-lost"],
    ["gmail_read_thread", "read-failed", "gmail-read-transport-failed"],
  ] as const) {
    const id = `${tool}:${code}`;
    timing.toolCalls.start(id, tool);
    if (stage) {
      timing.toolCalls.noteConnectorReadStage(id, stage);
    }
    timing.toolCalls.noteHostFailure(id, { operation: tool, errorClass: "Error", code });
    timing.toolCalls.finish(id, {
      status: "failed",
      toolFailure: { stage: "host", errorClass: "Error", reason: "error_result" },
    });
  }
  assert.deepEqual(
    timing.qualificationSpans("send").toolEvents.map((row) => {
      const event = telemetryEvent.parse(row);
      assert.equal(event.type, "tool.call");
      return event.facts.cause_code;
    }),
    [
      "reader-not-ready",
      "gmail-read-http-403",
      "gmail-invalid-request",
      "gmail-read-invalid-approval",
      "gmail-read-authorization-lost",
      "gmail-read-transport-failed",
    ],
  );
});

test("a live trace receives each call as it ends and the turn end sends only unwritten calls", () => {
  const timing = createProtectedTurnTiming(performance.now());
  const live: { id: string; status: string }[] = [];
  const hostFailed: unknown[] = [];
  const unmappedFailures: string[] = [];
  const toolAttempts: (string | undefined)[] = [];
  timing.toolCalls.retainForTrace();
  timing.toolCalls.writeLive("send", (event) => {
    assert.equal(event.trace_id, "send");
    live.push({ id: event.event_id, status: event.facts.status });
    toolAttempts.push(event.facts.attempt_id);
    if (event.facts.cause_code === "unmapped_failure") {
      unmappedFailures.push(event.facts.tool);
    }
    if (event.facts.tool === "research_topics") {
      const { reason, facts } = event;
      hostFailed.push({
        reason,
        status: facts.status,
        failure_stage: facts.failure_stage,
        operation: facts.operation,
        host_error_class: facts.host_error_class,
        host_failure_code: facts.host_failure_code,
        host_failure_frame: facts.host_failure_frame,
      });
    }
  });
  timing.toolCalls.start("written", "web_search", undefined, "primary");
  timing.toolCalls.start("written", "web_search", 4, "replacement");
  timing.toolCalls.finish("written", { status: "done" });
  timing.toolCalls.start("host-failed", "research_topics", undefined, "replacement");
  timing.toolCalls.note("host-failed", {
    failure: "tool_error",
    toolFailure: { stage: "host", errorClass: "TypeError", reason: "unknown" },
  });
  timing.toolCalls.noteHostFailure("host-failed", {
    operation: "research.update",
    errorClass: "TypeError",
    code: "ERR_INVALID_ARG_TYPE",
    sourceFrame: "member-research.ts:42",
  });
  timing.toolCalls.finish("host-failed", { status: "done" });
  timing.toolCalls.start("changed", "web_fetch");
  timing.toolCalls.finish("changed", { status: "done" });
  timing.toolCalls.note("changed", { returnedCount: 7 });
  timing.toolCalls.start("unmapped-file", "file");
  timing.toolCalls.finish("unmapped-file", {
    status: "failed",
    httpStatus: 200,
    toolFailure: { stage: "sdk", errorClass: "other", reason: "exception" },
  });
  timing.toolCalls.start("open", "bash");
  assert.deepEqual(
    live.map(({ status }) => status),
    ["done", "failed", "done", "failed"],
  );
  assert.deepEqual(unmappedFailures, ["file"]);
  assert.deepEqual(toolAttempts, ["primary", "replacement", undefined, undefined]);
  assert.deepEqual(hostFailed, [
    {
      reason: "unknown",
      status: "failed",
      failure_stage: "host",
      operation: "research.update",
      host_error_class: "TypeError",
      host_failure_code: "ERR_INVALID_ARG_TYPE",
      host_failure_frame: "member-research.ts:42",
    },
  ]);

  const ended = timing.qualificationSpans("send").toolEvents;
  assert.deepEqual(
    ended.map((event) => (event.type === "tool.call" ? event.facts.tool : event.type)),
    ["web_fetch", "bash"],
  );
  assert.equal(ended[0]?.event_id, live[2]?.id);
  assert.ok(ended[0]?.type === "tool.call");
  assert.equal(ended[0].facts.returned_count, 7);
});

test("stored tool outcomes describe evidence, not just whether the call returned", () => {
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  for (const [tool, details, status] of [
    ["memory_search", { results: [] }, "done"],
    ["sessions_history", { messages: [], truncated: true }, "done"],
    ["file", { writeApplied: true }, "done"],
    ["sessions_send", { status: "forbidden", error: "private target" }, "done"],
    ["gmail_read_thread", { status: "unavailable" }, "done"],
    ["bash", { content: "exit 1" }, "done"],
    ["browser_navigate", undefined, "interrupted"],
  ] as const) {
    timing.toolCalls.start(tool, tool);
    const outcome = projectHostToolResult(tool, details);
    if (outcome) {
      timing.toolCalls.noteResultOutcome(tool, outcome);
    }
    if (status !== "interrupted") {
      timing.toolCalls.finish(tool, { status });
    }
  }
  const events = timing.qualificationSpans("send").toolEvents;
  assert.deepEqual(
    events.flatMap((event) => (event.type === "tool.call" ? [event.facts.outcome] : [])),
    ["empty", "truncated", "ok", "refused", "failed", "unknown", "interrupted"],
  );
  assert.doesNotMatch(JSON.stringify(events), /private target|exit 1/u);
});

test("notification telemetry preserves accepted true and false, but omits unknown choices", () => {
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  for (const [id, tool, notify] of [
    ["alert", "notification_decision", true],
    ["quiet", "notification_decision", false],
    ["invalid", "notification_decision", undefined],
    ["other", "sessions_send", undefined],
  ] as const) {
    timing.toolCalls.start(id, tool);
    if (notify !== undefined) {
      timing.toolCalls.noteNotificationDecision(id, notify);
    } else if (id === "invalid") {
      timing.toolCalls.noteResultOutcome(id, "refused");
    }
    timing.toolCalls.finish(id, { status: "done" });
  }
  const facts = timing.qualificationSpans("send").toolEvents.map((row) => {
    const event = telemetryEvent.parse(row);
    assert.ok(event.type === "tool.call");
    return event.facts;
  });
  assert.deepEqual(
    facts.map((fact) => fact.notification_notify),
    [true, false, undefined, undefined],
  );
  assert.equal(facts[2]?.outcome, "refused");
});

test("the telemetry contract accepts a specific Messages window refusal without submitted dates", () => {
  const since = "2026-12-25T02:00:00Z";
  const problem = messagesWindowProblem({ since }, Date.UTC(2026, 11, 24));
  assert.ok(problem);
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  timing.toolCalls.start("messages", "search_messages");
  timing.toolCalls.noteArgumentFailure("messages", {
    argument_code: problem.code,
    argument_field: problem.field,
  });
  timing.toolCalls.finish("messages", {
    status: "failed",
    failure: "tool_error",
    toolFailure: { stage: "host", errorClass: "Error", reason: "invalid_arguments" },
  });
  const [event] = timing.qualificationSpans("send").toolEvents;
  const parsed = telemetryEvent.parse(event);
  assert.equal(parsed.type, "tool.call");
  assert.partialDeepStrictEqual(parsed.facts, {
    cause_code: "future_window",
    argument_code: "future_window",
    argument_field: "since",
    outcome: "refused",
  });
  assert.ok(!JSON.stringify(parsed).includes(since));
});

test("shell exits change telemetry outcome without rewriting SDK completion status", () => {
  const timing = createProtectedTurnTiming(performance.now());
  timing.toolCalls.retainForTrace();
  for (const [id, code] of [
    ["zero", 0],
    ["nonzero", 7],
    ["unknown", undefined],
  ] as const) {
    timing.toolCalls.start(id, "bash");
    timing.toolCalls.finish(id, { status: "done", shellExitCode: code });
  }
  assert.deepEqual(
    timing
      .qualificationSpans("send")
      .toolEvents.flatMap((event) =>
        event.type === "tool.call"
          ? [[event.facts.status, event.facts.outcome, event.facts.exit_code, event.reason]]
          : [],
      ),
    [
      ["done", "ok", 0, null],
      ["done", "failed", 7, "shell_nonzero_exit"],
      ["done", "unknown", undefined, null],
    ],
  );
});

test("native tool exposure records a stable hash and distinguishes unavailable metadata", (t) => {
  const gmail = { name: "gmail_search_threads", deferLoading: null };
  const browse = { name: "browser_navigate", deferLoading: true };
  const promptProfile = {
    inputBytes: { identity: 196, toolInstructions: 890, pluginCatalog: 54 },
    totalTokens: 2720,
    systemTokens: 1395,
    customInstructionTokens: 0,
    systemToolTokens: 1100,
    mcpToolTokens: 76,
    messageTokens: 149,
    skillTokens: null,
    tools: [{ name: gmail.name, descriptionBytes: 43, schemaBytes: 104, tokens: null }],
  };
  const record = finishedRecord(t, (timing) => {
    timing.nativeToolExposure(
      [
        { phase: "dispatch", tools: null },
        { phase: "first-response", tools: [gmail, browse], promptProfile },
        { phase: "playwright", tools: [browse, gmail] },
      ],
      [gmail.name, browse.name, "automation_state", "web_search"],
      "github_search_startup_timeout",
    );
    assert.deepEqual(timing.missingNativeTools(), [
      { name: "automation_state", reason: "missing_from_sdk_catalog" },
      { name: "web_search", reason: "github_search_startup_timeout" },
    ]);
    // A replacement attempt without catalog evidence must not inherit the notice.
    timing.nativeToolExposure([], [gmail.name, browse.name, "web_search"]);
    assert.equal(timing.missingNativeTools(), undefined);
  });
  assert.ok(Array.isArray(record.sdkToolExposure));
  const [dispatch, first, playwright] = record.sdkToolExposure;
  assert.deepEqual(dispatch, { phase: "dispatch", tools: null });
  assert.deepEqual(first.tools, [browse, gmail]);
  assert.deepEqual(first.promptProfile, promptProfile);
  assert.match(first.sha256, /^[a-f0-9]{64}$/u);
  assert.equal(playwright.sha256, first.sha256);
  assert.deepEqual(record.missingTools, [
    { name: "automation_state", reason: "missing_from_sdk_catalog" },
    { name: "web_search", reason: "github_search_startup_timeout" },
  ]);
});

void test("model totals add up a turn's requests and omit what none of them measured", (t) => {
  const record = finishedRecord(t, (timing) => {
    timing.modelRequests([
      request({
        wallDurationMs: 900.4,
        timeToFirstOutputMs: 300,
        inputTokens: 1200,
        outputTokens: 80,
      }),
      request({ wallDurationMs: 600.4, inputTokens: 800, cacheReadTokens: 512 }),
    ]);
  });

  assert.equal(record.modelRequests, 2);
  assert.equal(record.modelWallMs, 1501);
  assert.equal(record.modelFirstOutputMs, 300);
  assert.equal(record.modelInputTokens, 2000);
  assert.equal(record.modelOutputTokens, 80);
  assert.equal(record.modelCacheReadTokens, 512);
  assert.equal("modelFirstTextMs" in record, false);
  assert.equal("modelReasoningTokens" in record, false);
});

test("SDK turn order keeps attempt boundaries and the terminal verdict under its shared cap", (t) => {
  const narration = { kind: "narration", elapsedMs: 2 } as const;
  const noFinal = { kind: "no-final", elapsedMs: 10 } as const;
  const final = { kind: "final", elapsedMs: 3 } as const;
  const first = {
    events: [...Array.from({ length: 126 }, () => narration), noFinal],
    truncated: false,
  };
  const record = finishedRecord(t, (timing) => {
    timing.nativeSdkTurnOrder(first);
    timing.nativeSdkTurnOrder({ events: [narration, final], truncated: false });
  });
  assert.deepEqual(record.sdkTurnOrder, [first, { events: [final], truncated: true }]);
});

void test("a no-response turn keeps the last Sparky HTTP request facts rather than turn totals", (t) => {
  const lines: unknown[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    lines.push(args[1]);
  });
  const startedAt = performance.now() - 100;
  const timing = createProtectedTurnTiming(startedAt);
  for (let index = 1; index <= 17; index++) {
    timing.noteSparkyRequestOutcome({ finishReason: "tool_calls", promptTokens: index });
  }
  timing.noteSparkyRequestOutcome(
    {
      finishReason: "length",
      promptTokens: 100,
      completionTokens: 0,
      termination: "upstream_stream_disconnected",
      transportErrorCode: "UND_ERR_SOCKET",
    },
    startedAt + 2,
    startedAt + 4,
    startedAt + 10,
  );
  timing.finish("failed", { phase: "sdk_session", reason: "no_response" });
  const record = JSON.parse(String(lines[0]));
  assert.equal(record.outcome, "failed");
  assert.equal(record.failureReason, "no_response");
  assert.equal(record.sparkyRequestOutcomes.truncated, true);
  assert.equal(record.sparkyRequestOutcomes.requests[0]?.promptTokens, 3);
  assert.partialDeepStrictEqual(record.sparkyRequestOutcomes.requests.at(-1), {
    finishReason: "length",
    promptTokens: 100,
    completionTokens: 0,
    openedMs: 2,
    sentMs: 4,
    headersMs: 10,
    termination: "upstream_stream_disconnected",
    transportErrorCode: "UND_ERR_SOCKET",
  });
});

void test("tool totals count finished calls and split out search and fetch time", (t) => {
  const record = finishedRecord(t, (timing) => {
    timing.tool("search", 120.4);
    timing.tool("search", 80);
    timing.tool("widget", 30);
  });
  assert.equal(record.toolCalls, 3);
  assert.equal(record.toolMs, 230);
  assert.equal(record.searchMs, 200);
  assert.equal("fetchMs" in record, false);
});

void test("a turn with no model request or tool call reports neither", (t) => {
  const record = finishedRecord(t, (timing) => {
    timing.modelRequests([]);
  });
  assert.deepEqual(
    Object.keys(record).filter((key) => /^(model|tool|search|fetch)/u.test(key)),
    [],
  );
});

void test("a turn counts the worker requests the process finished while it ran", async (t) => {
  const lines: unknown[] = [];
  t.mock.method(console, "info", (...args: unknown[]) => {
    lines.push(args[1]);
  });
  const timing = createProtectedTurnTiming(performance.now());
  for (const [kind, requestClass] of [
    ["sqlite_writer", "execute"],
    ["stateRead", "userProfiles"],
  ] as const) {
    const tracked = trackWorkerRequest(kind, requestClass);
    tracked.started();
    tracked.completed();
  }
  // Diagnostic events reach listeners on a later tick.
  await waitForDiagnosticEventsDrained();
  timing.finish("complete");
  const record = JSON.parse(String(lines[0])) as Record<string, unknown>;
  assert.equal(record.sqliteBrokerRequests, 1);
  assert.equal(record.workerTasks, 1);
  assert.equal(record.transcriptTasks, 0);
  for (const name of processLoadNotes) {
    assert.ok(Number.isInteger(record[name]) && Number(record[name]) >= 0, name);
  }
});
