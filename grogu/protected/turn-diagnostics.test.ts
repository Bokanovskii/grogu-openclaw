import assert from "node:assert/strict";
import { test } from "node:test";
import { FailoverError } from "../../src/agents/failover/error.js";
import { publicError } from "./errors.js";
import { turnDiagnostics, turnErrorIssue } from "./turn-diagnostics.js";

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
});
