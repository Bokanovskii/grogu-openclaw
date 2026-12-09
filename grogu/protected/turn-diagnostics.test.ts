import assert from "node:assert/strict";
import { test } from "node:test";
import { FailoverError } from "../../src/agents/failover/error.js";
import { publicError } from "./errors.js";
import { toolTurnIssue, turnDiagnostics, turnErrorIssue } from "./turn-diagnostics.js";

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
