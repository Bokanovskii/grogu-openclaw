import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { startProtectedWorkerHealth } from "./member-worker-health.js";

void test("worker health samples independently of reads and alerts once per sustained outage", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  let guestReady = true;
  let samples = 0;
  let alerts = 0;
  const health = startProtectedWorkerHealth(
    async () => {
      samples++;
      if (!guestReady) {
        throw new Error("Synthetic worker unavailable.");
      }
    },
    () => alerts++,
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
  assert.equal(alerts, 0);
  await tick();
  await tick();
  assert.equal(alerts, 1);

  guestReady = true;
  await tick();
  assert.equal(health.ready(), true);
  guestReady = false;
  for (let i = 0; i < 4; i++) {
    await tick();
  }
  assert.equal(alerts, 2);
  health.stop();
  await tick();
  assert.equal(samples, 11);
  assert.equal(health.ready(), false);
});
