import assert from "node:assert/strict";
import test from "node:test";
import { withPrivateLogScope } from "../../src/logging/console.js";
import { createOwnerRouteCounts } from "./owner-route-counts.js";

test("the timed batch emits counts even when a private turn starts it", (t) => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: new Date("2026-12-05T00:00:00Z") });
  const output = t.mock.method(console, "info", () => {});
  const counts = createOwnerRouteCounts();

  withPrivateLogScope(() => counts.record("private-host-route"));
  counts.record("sdk");
  withPrivateLogScope(() => t.mock.timers.tick(5 * 60_000));
  counts.flush();

  assert.deepEqual(
    output.mock.calls.map(({ arguments: args }) => args),
    [
      [
        "[protected-owner-route-counts]",
        '{"day":"2026-12-05","counts":{"private-host-route":1,"sdk":1}}',
      ],
    ],
  );
});
