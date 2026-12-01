import assert from "node:assert/strict";
import { test } from "node:test";
import { createSyntheticPausedPersonalReadPolicy } from "./personal-mcp-scheduled-grant.js";

const operation = {
  connectionId: "synthetic-connection",
  tool: "read_events",
  arguments: { limit: 1, range: { day: "monday" } },
};
const automation = {
  id: "reviewed-job",
  centralOwnerProfileId: "member-a",
  definitionRevision: 3,
  enabled: false,
  relation: "owner",
} as const;
const candidate = {
  profileId: "member-a",
  automationId: automation.id,
  automation,
  operation,
  now: 100,
};
const reviewed = {
  profileId: "member-a",
  automationId: automation.id,
  definitionRevision: automation.definitionRevision,
  operation,
  expiresAt: 200,
};

void test("paused personal read policy matches only the exact reviewed job and operation", () => {
  const grant = {
    ...reviewed,
    operation: structuredClone(operation),
    revoked: new AbortController().signal,
  };
  const matches = createSyntheticPausedPersonalReadPolicy(grant);
  assert.equal(createSyntheticPausedPersonalReadPolicy()(candidate), false);
  assert.equal(matches(candidate), true);

  grant.operation.arguments.range.day = "tuesday";
  assert.equal(matches(candidate), true);
  for (const [label, change] of [
    ["different member", { profileId: "member-b" }],
    ["different job", { automationId: "other-job" }],
    ["missing job", { automation: undefined }],
    ["other worker record", { automation: { ...automation, id: "other-job" } }],
    ["changed owner", { automation: { ...automation, centralOwnerProfileId: "member-b" } }],
    ["non-central owner", { automation: { ...automation, relation: "follower" as const } }],
    ["enabled job", { automation: { ...automation, enabled: true } }],
    ["another connection", { operation: { ...operation, connectionId: "other-connection" } }],
    ["another tool", { operation: { ...operation, tool: "list_calendars" } }],
    ["different input", { operation: { ...operation, arguments: grant.operation.arguments } }],
    [
      "additional input",
      { operation: { ...operation, arguments: { ...operation.arguments, extra: true } } },
    ],
  ] as const) {
    assert.equal(matches({ ...candidate, ...change }), false, label);
  }
});

void test("paused personal read policy stops matching on revision change, expiry or revocation", () => {
  const revoked = new AbortController();
  const matches = createSyntheticPausedPersonalReadPolicy({ ...reviewed, revoked: revoked.signal });
  assert.equal(matches(candidate), true);
  assert.equal(
    matches({ ...candidate, automation: { ...automation, definitionRevision: 4 } }),
    false,
  );
  assert.equal(matches({ ...candidate, now: reviewed.expiresAt }), false);
  revoked.abort();
  assert.equal(matches(candidate), false);
});
