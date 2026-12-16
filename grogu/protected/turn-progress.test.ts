import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ProtectedTurnEventSchema,
  type ProtectedTurnProgressEvent,
} from "@openclaw/gateway-protocol/protected";
import { Value } from "typebox/value";
import { createNativeCompactionProgress, createTurnProgress } from "./turn-progress.js";

function harness() {
  let clock = 0;
  let pending: { run: () => void; at: number } | undefined;
  const events: ProtectedTurnProgressEvent[] = [];
  const progress = createTurnProgress((event) => events.push(event), {
    now: () => clock,
    timer: (run, delayMs) => {
      const entry = { run, at: clock + delayMs };
      pending = entry;
      return () => {
        if (pending === entry) {
          pending = undefined;
        }
      };
    },
  });
  const advance = (ms: number) => {
    clock += ms;
    if (pending && pending.at <= clock) {
      const { run } = pending;
      pending = undefined;
      run();
    }
  };
  return { progress, events, advance, hasTimer: () => pending !== undefined };
}

void test("a model request names only an observed silence and clears when output begins", () => {
  const { progress, events, advance } = harness();
  progress.modelCallStarted();
  advance(9_000);
  progress.output();
  assert.deepEqual(events, [], "A prompt that answers promptly keeps the plain thinking state.");

  progress.modelCallStarted();
  advance(10_000);
  progress.output();
  assert.deepEqual(events, [
    { type: "progress", phase: "waiting", elapsedMs: 10_000 },
    { type: "progress", phase: "responding" },
  ]);
  assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
});

void test("scheduled retries count down and the retried request replaces the countdown", () => {
  const { progress, events, advance, hasTimer } = harness();
  progress.modelCallStarted();
  progress.agentEvent("run_status", {
    phase: "retrying",
    reason: "rate_limit",
    attempt: 2,
    maxAttempts: 10,
    delayMs: 4_200,
  });
  assert.equal(hasTimer(), false, "A retry ends the silent-request wait it replaced.");
  for (const ignored of [
    { phase: "retrying", reason: "output_limit", attempt: 2, maxAttempts: 3, delayMs: 0 },
    { phase: "retrying", reason: "timeout", attempt: 1.5, maxAttempts: 3, delayMs: 10 },
    { phase: "started" },
  ]) {
    progress.agentEvent("run_status", ignored);
  }
  progress.agentEvent("run_status", {
    phase: "retrying",
    reason: "timeout",
    attempt: 3,
    maxAttempts: 10,
    delayMs: 8_000,
  });
  advance(8_000);
  progress.modelCallStarted();
  advance(30_000);
  progress.output();
  assert.deepEqual(events, [
    {
      type: "progress",
      phase: "retrying",
      reason: "busy",
      attempt: 2,
      maxAttempts: 10,
      retryInMs: 4_200,
    },
    {
      type: "progress",
      phase: "retrying",
      reason: "unavailable",
      attempt: 3,
      maxAttempts: 10,
      retryInMs: 8_000,
    },
    { type: "progress", phase: "waiting", elapsedMs: 0 },
    { type: "progress", phase: "responding" },
  ]);
  assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
});

void test("memory saving and compaction are shown, and closing cancels a pending wait", () => {
  const { progress, events, advance } = harness();
  progress.savingMemory();
  progress.agentEvent("compaction", { phase: "start" });
  progress.agentEvent("compaction", { phase: "end", completed: true });
  progress.output();
  progress.modelCallStarted();
  progress.close();
  advance(60_000);
  assert.deepEqual(events, [
    { type: "progress", phase: "saving-memory" },
    { type: "progress", phase: "compacting" },
    { type: "progress", phase: "responding" },
  ]);
  assert.ok(events.every((event) => Value.Check(ProtectedTurnEventSchema, event)));
});

void test("native SDK compaction is named while silent and timed once it settles", () => {
  let clock = 1_000;
  const events: ProtectedTurnProgressEvent[] = [];
  const marks: [string, number | undefined][] = [];
  const notes: [string, number][] = [];
  const compaction = createNativeCompactionProgress({
    progress: (event) => events.push(event),
    markStep: (step, at) => marks.push([step, at]),
    noteTiming: (name, value) => notes.push([name, value]),
    now: () => clock,
  });
  compaction("done", true);
  compaction("running", true);
  compaction("running", true);
  clock += 193_000;
  compaction("done", true);
  compaction("running", false);
  clock += 2_000;
  compaction("done", false);
  assert.deepEqual(
    events.map((event) => event.phase),
    ["compacting", "responding"],
  );
  for (const event of events) {
    assert.ok(Value.Check(ProtectedTurnEventSchema, event));
  }
  assert.deepEqual(marks, [
    ["sdkCompactionStarted", 1_000],
    ["sdkCompactionSettled", 194_000],
    ["sdkCompactionStarted", 194_000],
    ["sdkCompactionSettled", 196_000],
  ]);
  assert.deepEqual(notes, [
    ["sdkCompactionMs", 193_000],
    ["sdkCompactionMs", 195_000],
  ]);
});
