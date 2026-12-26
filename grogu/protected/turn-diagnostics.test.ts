import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { FailoverError } from "../../src/agents/failover/error.js";
import { isProtectedRunDetails } from "../../src/state/protected-run-details.js";
import {
  encodeProtectedToolEvidence,
  parseProtectedToolEvidence,
} from "../../src/state/protected-tool-telemetry.js";
import { ProtectedRequestFieldError, publicError } from "./errors.js";
import {
  MemberWorkerConnectionLost,
  MemberWorkerControlTimeout,
  MemberWorkerFailure,
  MemberWorkerRetirementError,
} from "./member-worker-contract.js";
import { NativeJournalOpenFailure } from "./member-worker-native-session.js";
import {
  boundedNativeReplyFailure,
  JournalProjectionMismatch,
  journalHistoryMismatch,
  journalPublishFailure,
  retainedSdkFailureSchema,
  toolTurnIssue,
  turnDiagnostics,
  turnErrorIssue,
  turnRequestField,
  workerCleanupFailure,
} from "./turn-diagnostics.js";

void test("worker retirement keeps the close refusal separate from the original failure", () => {
  const failure = new MemberWorkerRetirementError(
    new MemberWorkerConnectionLost("Synthetic disconnect."),
    new AggregateError([], "Private cleanup detail.", {
      cause: new MemberWorkerFailure("workspace-close-unconfirmed", "workspace.close"),
    }),
  );
  const details = { workerCleanupFailure: workerCleanupFailure(failure) };
  assert.deepEqual(details, { workerCleanupFailure: "workspace_close_unconfirmed" });
  assert.ok(isProtectedRunDetails(details));
  assert.equal(turnErrorIssue(publicError(failure), "sdk_session", failure).reason, "worker_died");
  assert.equal(workerCleanupFailure(new Error("Unrelated SDK failure.")), undefined);
});

void test("a worker that stops answering mid-reply is not recorded as a model stream error", () => {
  const timeout = new MemberWorkerControlTimeout("reply");
  for (const failure of [timeout, new MemberWorkerRetirementError(timeout, timeout)]) {
    assert.deepEqual(turnErrorIssue(publicError(failure), "stream", failure), {
      phase: "worker",
      reason: "worker_unavailable",
      summary: "The private worker stopped responding.",
    });
  }
});

void test("missing final replies carry a fixed diagnostic accepted by the timing reader", () => {
  const receipt = {
    provider: "sparky",
    model: "fixture",
    code: "no_response",
    errorClass: "Error",
    frames: [],
    message: boundedNativeReplyFailure("no_response"),
  };
  assert.equal(receipt.message, "The SDK did not return a final assistant reply.");
  assert.ok(Value.Check(retainedSdkFailureSchema, receipt));
  assert.equal(boundedNativeReplyFailure("Synthetic private input"), undefined);
});

void test("batched research lookup evidence stays storable", () => {
  const lookup = {
    tool: "research_topics",
    operation: "lookup",
    status: "done" as const,
    durationMs: 1,
  };
  assert.ok(
    encodeProtectedToolEvidence({
      calls: [{ ...lookup, requestedLimit: 50, returnedCount: 400 }],
      truncated: false,
    }),
  );
  assert.ok(
    encodeProtectedToolEvidence({ calls: [{ ...lookup, returnedCount: 120 }], truncated: false }),
  );
  assert.deepEqual(
    JSON.parse(
      encodeProtectedToolEvidence({
        calls: [{ ...lookup, requestedLimit: 2, returnedCount: 41 }],
        truncated: false,
      })!,
    ),
    {
      calls: [],
      truncated: false,
      rejected: [{ index: 0, tool: "research_topics", field: "returnedCount" }],
    },
  );
});

void test("one invalid receipt is dropped and named while the run's other receipts are kept", () => {
  const valid = {
    tool: "web_search",
    operation: "web_search",
    status: "done" as const,
    durationMs: 1,
  };
  // An unadmitted research limit (schema allows 1-50) used to reject the whole run row.
  const badLimit = {
    tool: "research_topics",
    operation: "due",
    status: "failed" as const,
    durationMs: 1,
    requestedLimit: 100,
    hostFailureDetail: "Synthetic private validation text",
    toolFailure: {
      stage: "host" as const,
      errorClass: "ToolInputError" as const,
      reason: "invalid_arguments" as const,
    },
  };
  const misplaced = { ...valid, tool: "bash", operation: "bash", postFailureCode: "synthetic" };
  const encoded = encodeProtectedToolEvidence({
    calls: [valid, badLimit, misplaced, { ...valid, secret: "Synthetic private value" } as never],
    truncated: false,
  });
  assert.ok(encoded);
  assert.doesNotMatch(encoded, /Synthetic private/u);
  assert.deepEqual(parseProtectedToolEvidence(encoded), {
    calls: [valid],
    truncated: false,
    rejected: [
      { index: 1, tool: "research_topics", field: "requestedLimit" },
      { index: 2, tool: "bash", field: "postFailureCode" },
      { index: 3, tool: "web_search", field: "additionalProperties" },
    ],
  });
});

void test("a history mismatch is storable and names where fields diverged without content", () => {
  const user = { id: "u1", role: "user", text: "private question" };
  const before = [
    user,
    { id: "a1", role: "assistant", text: "private answer", status: "complete" },
  ];
  const projected = [
    user,
    { id: "a1", role: "assistant", text: "private answer, joined", status: "complete" },
    { id: "u2", role: "user", text: "next" },
    { id: "a2", role: "assistant", text: "reply", status: "complete" },
  ];
  const journal = journalPublishFailure(
    new JournalProjectionMismatch("history", journalHistoryMismatch(before, projected)),
  );
  assert.deepEqual(journal, {
    phase: "journal_publish",
    reason: "projection_mismatch",
    mismatch: "history",
    history: {
      beforeCount: 2,
      projectedCount: 4,
      firstDiff: 1,
      beforeRole: "assistant",
      projectedRole: "assistant",
      fields: ["text"],
    },
  });
  assert.doesNotMatch(JSON.stringify(journal), /private/u);
  // Usage telemetry stores this as runDetails.journalFailure; rejecting it left the turn unstored.
  assert.ok(isProtectedRunDetails({ journalFailure: journal }));
  assert.ok(
    Value.Check(retainedSdkFailureSchema, {
      provider: "sparky",
      model: "fixture",
      code: "sdk_error",
      errorClass: "Error",
      frames: [],
      message: "Exception message withheld.",
      journal,
    }),
  );
});

void test("shared diagnostics describe an identity refusal without revealing its exact status", () => {
  const failure = new NativeJournalOpenFailure(
    {
      type: "journalOpenFailed",
      phase: "create",
      reason: "github_identity",
      identityFailure: { endpoint: "copilot_user", kind: "http", httpStatus: 403, bodyBytes: 61 },
    },
    "The SDK could not establish its GitHub identity.",
  );
  const response = publicError(failure);
  assert.match(response.message, /Reconnect GitHub Copilot/u);
  assert.deepEqual(turnErrorIssue(response, "sdk_session", failure), {
    phase: "sdk_session",
    reason: "auth",
    summary: response.message,
  });
});

void test("a Sparky rate limit stays specific without a model request receipt", () => {
  const failure = new Error("Turn failed.", {
    cause: new FailoverError("Synthetic provider rejection.", {
      reason: "rate_limit",
      provider: "sparky",
      status: 429,
    }),
  });

  const response = publicError(failure);
  const diagnostics = turnDiagnostics(
    "fixture-run",
    31,
    [],
    new Map(),
    turnErrorIssue(response, "provider_request"),
  );
  assert.equal(response.status, 503);
  assert.match(response.message, /Sparky reached its rate limit/u);
  assert.equal(diagnostics?.outcome, "failed");
  assert.equal(diagnostics?.durationMs, 31);
  assert.deepEqual(diagnostics?.issue, {
    phase: "provider_request",
    reason: "rate_limit",
    summary: response.message,
    httpStatus: 429,
  });

  void test("a flight tool warning describes the known refusal without exposing inputs", () => {
    assert.deepEqual(toolTurnIssue("get_flights", 429), {
      phase: "tool",
      reason: "tool_error",
      toolName: "get_flights",
      httpStatus: 429,
      summary: "get_flights was rate limited (HTTP 429).",
    });
    assert.equal(
      toolTurnIssue("get_flights", undefined, undefined, "invalid_arguments").summary,
      "get_flights rejected the request details.",
    );
    assert.equal(
      toolTurnIssue("research_topics", undefined, undefined, "error_result").summary,
      "research_topics returned an error.",
    );
    assert.equal(
      toolTurnIssue("get_flights").summary,
      "get_flights failed without a specific error.",
    );
    // Newer servers may send reasons this build does not know, including inherited key names.
    for (const reason of ["future_reason", "constructor"]) {
      assert.equal(
        toolTurnIssue("get_flights", undefined, undefined, reason).summary,
        "get_flights failed without a specific error.",
      );
    }
    // The SDK reports transport failures as exceptions; the classified fetch cause wins.
    assert.equal(
      toolTurnIssue("web_fetch", undefined, undefined, "exception", "connection").summary,
      "web_fetch could not connect to the server.",
    );
    assert.equal(
      toolTurnIssue("web_fetch", undefined, undefined, "exception", "blocked_address").summary,
      "web_fetch was blocked from fetching a private or reserved address.",
    );
    assert.equal(
      toolTurnIssue("web_fetch", undefined, undefined, "exception", "unclassified").summary,
      "web_fetch failed with an internal error.",
    );
  });
});

void test("a rejected Send names the invalid schema field, never a client key or value", () => {
  const send = { text: "hello", provider: "sparky" };
  assert.deepEqual(
    [
      { provider: "sparky" },
      { ...send, text: 3 },
      { ...send, credential: { privateKey: "private-value" } },
      { ...send, "private-key": "private-value" },
      "private-value",
    ].map(turnRequestField),
    ["text", "text", "credential", "unknown_field", "body"],
  );
  assert.deepEqual(turnErrorIssue(new ProtectedRequestFieldError("accountGrantId"), "admission"), {
    phase: "admission",
    reason: "admission_rejected",
    summary: 'The request field "accountGrantId" was invalid.',
  });
});
