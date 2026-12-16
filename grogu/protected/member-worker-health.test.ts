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
  await tick();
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
