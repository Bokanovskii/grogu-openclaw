import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import { startProtectedWorkerHealth } from "./member-worker-health.js";

void test("worker health samples independently of reads and alerts once per sustained outage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = true;
  let guestError: Error = new Error("Synthetic worker unavailable.");
  let samples = 0;
  const alerts: unknown[] = [];
  const health = startProtectedWorkerHealth(
    async () => {
      samples++;
      if (!guestReady) {
        throw guestError;
      }
    },
    (error) => alerts.push(error),
    () => clock,
  );
  t.after(health.stop);
  const tick = async () => {
    clock += 10_000;
    t.mock.timers.tick(10_000);
    await setImmediate();
  };
  assert.equal(health.ready(), false);
  await setImmediate();
  assert.equal(health.ready(), true);
  assert.equal(health.ready(), true);
  assert.equal(samples, 1);

  guestReady = false;
  await tick();
  assert.equal(health.ready(), false);
  for (let i = 0; i < 17; i++) {
    await tick();
  }
  assert.equal(alerts.length, 0);
  await tick();
  await tick();
  assert.deepEqual(alerts, ["runtime-unavailable"]);

  guestReady = true;
  for (let i = 0; i < 7; i++) {
    await tick();
  }
  assert.equal(health.ready(), true);
  guestReady = false;
  for (let i = 0; i < 19; i++) {
    await tick();
  }
  assert.deepEqual(alerts, ["runtime-unavailable", "runtime-unavailable"]);
  const filesystem = new MemberWorkerFailure("filesystem-unavailable", "readiness");
  guestError = filesystem;
  await tick();
  await tick();
  assert.equal(alerts[2], "filesystem-unavailable");
  assert.equal(alerts.length, 3);
  const samplesBeforeStop = samples;
  health.stop();
  await tick();
  assert.equal(samples, samplesBeforeStop);
  assert.equal(health.ready(), false);
});

void test("worker health alerts when readiness keeps flapping for three minutes", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = true;
  const alerts: unknown[] = [];
  t.mock.method(process.stderr, "write", () => true);
  const health = startProtectedWorkerHealth(
    async () => {
      const ready = guestReady;
      guestReady = !guestReady;
      if (!ready) {
        throw new MemberWorkerFailure("not-ready", "readiness.native");
      }
    },
    (reason) => alerts.push(reason),
    () => clock,
  );
  t.after(health.stop);
  await setImmediate();
  // Production flapped as ready for 10 s, then unready for one 2 s retry.
  for (let elapsed = 0; elapsed < 200_000;) {
    const delay = guestReady ? 2_000 : 10_000;
    clock += delay;
    elapsed += delay;
    t.mock.timers.tick(delay);
    await setImmediate();
  }
  assert.deepEqual(alerts, ["runtime-unavailable"]);
});

void test("worker health reports recovery within seconds of an unready sample", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = false;
  const logs: string[] = [];
  t.mock.method(process.stderr, "write", (line: string) => {
    logs.push(line);
    return true;
  });

  const health = startProtectedWorkerHealth(
    async () => {
      if (!guestReady) {
        throw new MemberWorkerFailure("not-ready", "readiness");
      }
    },
    () => {},
    () => clock,
  );
  t.after(health.stop);
  await setImmediate();
  assert.equal(health.ready(), false);
  clock += 2_000;
  t.mock.timers.tick(2_000);
  await setImmediate();
  guestReady = true;
  clock += 2_000;
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.equal(health.ready(), true);
  clock += 15_000;
  assert.equal(health.ready(), false);
  assert.equal(health.ready(), false);
  assert.deepEqual(
    logs.map((line) => JSON.parse(line).reason),
    ["not-ready", "recovered", "sample-expired"],
  );
});

void test("worker outage alerts on repeated failed turns despite successful readiness samples", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = true;
  const alerts: string[] = [];
  const health = startProtectedWorkerHealth(
    async () => {
      if (!guestReady) {
        throw new MemberWorkerFailure("not-ready", "readiness");
      }
    },
    (reason) => alerts.push(reason),
    () => clock,
  );
  t.after(health.stop);
  await setImmediate();
  const tick = async (ms: number) => {
    clock += ms;
    t.mock.timers.tick(ms);
    await setImmediate();
  };
  for (let index = 0; index < 4; index++) {
    guestReady = false;
    await tick(10_000);
    health.recordTurn("worker-failed");
    assert.equal(alerts.length, index < 2 ? 0 : 1);
    guestReady = true;
    await tick(2_000);
    assert.equal(health.ready(), true);
  }
  assert.deepEqual(alerts, ["turn-failures"]);
  guestReady = false;
  await tick(10_000);
  await tick(180_000);
  assert.deepEqual(alerts, ["turn-failures", "runtime-unavailable"]);
  guestReady = true;
  await tick(2_000);
  await tick(60_000);
  health.recordTurn("complete");
  for (let index = 0; index < 3; index++) {
    health.recordTurn("worker-failed");
  }
  assert.deepEqual(alerts, ["turn-failures", "runtime-unavailable", "turn-failures"]);
});

void test("a workspace disk failure invalidates readiness and an in-flight successful sample", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const stale = Promise.withResolvers<void>();
  let calls = 0;
  const alerts: string[] = [];
  const health = startProtectedWorkerHealth(
    async () => {
      if (++calls === 2) {
        return stale.promise;
      }
      if (calls > 2) {
        throw new MemberWorkerFailure("filesystem-unavailable", "readiness.native");
      }
    },
    (reason) => alerts.push(reason),
  );
  t.after(health.stop);
  await setImmediate();
  assert.equal(health.ready(), true);
  t.mock.timers.tick(10_000);
  health.recordTurn("worker-disk-io");
  assert.equal(health.unavailableReason(), "workspace-disk-io");
  stale.resolve();
  await setImmediate();
  assert.equal(health.ready(), false);
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(alerts, ["filesystem-unavailable"]);
});
