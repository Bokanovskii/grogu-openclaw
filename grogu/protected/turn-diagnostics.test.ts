import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { FailoverError } from "../../src/agents/failover/error.js";
import { isProtectedRunDetails } from "../../src/state/protected-run-details.js";
import { encodeProtectedToolEvidence } from "../../src/state/protected-tool-telemetry.js";
import { publicError } from "./errors.js";
import {
  boundedNativeReplyFailure,
  JournalProjectionMismatch,
  journalHistoryMismatch,
  journalPublishFailure,
  retainedSdkFailureSchema,
  toolTurnIssue,
  turnDiagnostics,
  turnErrorIssue,
} from "./turn-diagnostics.js";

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
  assert.throws(() =>
    encodeProtectedToolEvidence({
      calls: [{ ...lookup, requestedLimit: 2, returnedCount: 41 }],
      truncated: false,
    }),
  );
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
  });
});
