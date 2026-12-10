import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { MemberWorkerFailure } from "./member-worker-contract.js";
import { startProtectedWorkerHealth } from "./member-worker-health.js";

void test("worker health samples independently of reads and alerts once per sustained outage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = true;
  let guestError = new Error("Synthetic worker unavailable.");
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
  await tick();
  await tick();
  assert.equal(alerts.length, 0);
  await tick();
  await tick();
  assert.deepEqual(alerts, [guestError]);

  guestReady = true;
  await tick();
  assert.equal(health.ready(), true);
  guestReady = false;
  for (let i = 0; i < 4; i++) {
    await tick();
  }
  assert.deepEqual(alerts, [guestError, guestError]);
  const filesystem = new MemberWorkerFailure("filesystem-unavailable", "readiness");
  guestError = filesystem;
  await tick();
  await tick();
  assert.equal(alerts[2], filesystem);
  assert.equal(alerts.length, 3);
  health.stop();
  await tick();
  assert.equal(samples, 13);
  assert.equal(health.ready(), false);
});
