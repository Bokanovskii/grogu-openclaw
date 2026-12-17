import assert from "node:assert/strict";
import test from "node:test";
import { summarizeSendCompaction } from "./lib/sweep-send-compaction.mjs";

test("the Send sweep distinguishes missing timing from no compaction event", () => {
  const runs = new Map([
    ["quiet", "chat"],
    ["missing", "chat"],
    ["started", "chat"],
    ["background", "research"],
  ]);
  const timing = {
    timed: ["quiet", "started", "background", "withheld"],
    measured: { background: 4200 },
    unsettled: ["started"],
  };
  assert.deepEqual(summarizeSendCompaction(runs, timing), {
    timedSends: 2,
    missingTimingSends: 1,
    sendsWithoutCompactionEvent: 1,
    completedMeasuredSends: 0,
    unsettledInteractive: 1,
    unmatchedTimingRows: 1,
    unmatchedMeasurements: 0,
    p95Ms: null,
    maxMs: null,
    overOneSecond: [],
  });
  timing.measured.started = 1100;
  const measured = summarizeSendCompaction(runs, timing);
  assert.equal(measured.unsettledInteractive, 0);
  assert.equal(measured.p95Ms, 1100);
  assert.deepEqual(measured.overOneSecond, [{ runId: "started", ms: 1100 }]);
});
