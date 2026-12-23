import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import { ProtectedActivitySchema } from "./protected-activity.js";

void test("failed tool rows accept tool-failure reasons added after a client was built", () => {
  const row = (reason: string) => ({
    id: "call_1",
    kind: "tool",
    label: "Using a tool",
    status: "failed",
    tool: "get_flights",
    detail: { reason },
  });
  // tool_reported_error shipped after installed clients vendored the protocol; a closed enum
  // made every chat holding such a row fail the client's response check.
  for (const reason of ["tool_reported_error", "a_reason_added_later"]) {
    assert.equal(Value.Check(ProtectedActivitySchema, row(reason)), true, reason);
  }
  for (const reason of ["", "Tool Error", "x".repeat(49)]) {
    assert.equal(Value.Check(ProtectedActivitySchema, row(reason)), false, reason);
  }
});
