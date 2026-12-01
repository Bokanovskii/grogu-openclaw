import assert from "node:assert/strict";
import { test } from "node:test";
import { Value } from "typebox/value";
import {
  ProtectedAutomationReplyRequestSchema,
  ProtectedCloseTopicRequestSchema,
  ProtectedTopicOutcomesResponseSchema,
} from "./protected-conversations.js";

void test("reply and Close requests cannot supply destination sessions or bypass confirmation", () => {
  const reply = {
    requestId: "member-operation",
    resultId: "result",
    destination: "new",
  };
  assert.equal(Value.Check(ProtectedAutomationReplyRequestSchema, reply), true);
  for (const field of ["chatId", "sessionId", "sessionKey", "profileId"]) {
    assert.equal(
      Value.Check(ProtectedAutomationReplyRequestSchema, { ...reply, [field]: "foreign" }),
      false,
    );
  }
  const close = {
    requestId: "close-operation",
    expectedRevision: "12",
    lane: "member",
    confirm: true,
  };
  assert.equal(Value.Check(ProtectedCloseTopicRequestSchema, close), true);
  assert.equal(Value.Check(ProtectedCloseTopicRequestSchema, { ...close, confirm: false }), false);
  assert.equal(
    Value.Check(ProtectedCloseTopicRequestSchema, { ...close, expectedRevision: "0" }),
    false,
  );
});

void test("outcome pages preserve manual closure without a fabricated alert and bound page size", () => {
  const outcome = {
    id: "outcome",
    topicId: "goal",
    title: "Synthetic goal",
    outcome: "closed-by-member",
    summary: "The member stopped this goal.",
    completedAtMs: 1000,
  };
  assert.equal(Value.Check(ProtectedTopicOutcomesResponseSchema, { outcomes: [outcome] }), true);
  assert.equal(
    Value.Check(ProtectedTopicOutcomesResponseSchema, {
      outcomes: [outcome],
      nextCursor: "opaque",
    }),
    true,
  );
  assert.equal(
    Value.Check(ProtectedTopicOutcomesResponseSchema, {
      outcomes: Array.from({ length: 51 }, () => outcome),
    }),
    false,
  );
  assert.equal(
    Value.Check(ProtectedTopicOutcomesResponseSchema, { outcomes: [outcome], total: 1 }),
    false,
  );
  assert.equal(
    Value.Check(ProtectedTopicOutcomesResponseSchema, {
      outcomes: [{ ...outcome, main: { chatId: "main" } }],
    }),
    false,
  );
});
