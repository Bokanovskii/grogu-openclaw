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
    background: {
      research: {
        timedRuns: 1,
        measuredRuns: 1,
        unsettledRuns: 0,
        p95Ms: 4200,
        maxMs: 4200,
        overOneSecond: [{ runId: "background", ms: 4200 }],
      },
    },
  });
  timing.measured.started = 1100;
  const measured = summarizeSendCompaction(runs, timing);
  assert.equal(measured.unsettledInteractive, 0);
  assert.equal(measured.p95Ms, 1100);
  assert.deepEqual(measured.overOneSecond, [{ runId: "started", ms: 1100 }]);
});

test("the sweep reports automation compaction apart from Sends", () => {
  const runs = new Map([
    ["send", "chat"],
    ["slow", "automation"],
    ["quick", "automation"],
    ["open", "automation"],
    ["untimed", "automation"],
  ]);
  const summary = summarizeSendCompaction(runs, {
    timed: ["send", "slow", "quick", "open"],
    measured: { send: 40, slow: 888040, quick: 300 },
    unsettled: ["open"],
  });
  assert.equal(summary.completedMeasuredSends, 1);
  assert.equal(summary.maxMs, 40);
  assert.deepEqual(summary.background, {
    automation: {
      timedRuns: 3,
      measuredRuns: 2,
      unsettledRuns: 1,
      p95Ms: 888040,
      maxMs: 888040,
      overOneSecond: [{ runId: "slow", ms: 888040 }],
    },
  });
});
