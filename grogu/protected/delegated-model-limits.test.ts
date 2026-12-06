import assert from "node:assert/strict";
import { test } from "node:test";
import { createDelegatedModelLimits, DelegatedModelLimitError } from "./delegated-model-limits.js";

test("delegated usage checks run synchronously and reset at Pacific midnight across DST", () => {
  let now = Date.parse("2027-03-14T08:00:00Z"); // Pacific midnight before the spring change.
  const policy = createDelegatedModelLimits(() => now);
  const scope = { profileId: "member", provider: "github-copilot", modelId: "luna" } as const;
  const capped = { uncachedInput24h: 100, output24h: null };
  const resetsAt = Date.parse("2027-03-15T07:00:00Z");
  policy.seed([{ ...scope, uncachedInput: 75, output: 5, resetsAt }]);
  assert.doesNotThrow(() => policy.assertAvailable(scope, capped, 25));
  assert.throws(
    () => policy.assertAvailable(scope, capped, 26),
    (error) =>
      error instanceof DelegatedModelLimitError &&
      error.details.limit === "uncachedInput24h" &&
      error.details.resetsAt === resetsAt,
  );
  assert.throws(
    () => policy.assertAvailable(scope, capped, 101),
    (error) => error instanceof DelegatedModelLimitError && error.details.resetsAt === null,
  );
  const outputCap = { uncachedInput24h: null, output24h: 5 };
  now = resetsAt - 1;
  assert.deepEqual(policy.status(scope, outputCap), { limitReached: true, resetsAt });
  assert.doesNotThrow(() => policy.assertAvailable(scope, { ...outputCap, output24h: null }));
  assert.doesNotThrow(() => policy.assertAvailable({ ...scope, profileId: "another" }, outputCap));
  now = resetsAt;
  assert.deepEqual(policy.status(scope, outputCap), { limitReached: false, resetsAt: null });
  assert.deepEqual(policy.usage(scope), { uncachedInput: 0, output: 0 });
});
