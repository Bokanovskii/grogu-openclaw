import assert from "node:assert/strict";
import { test } from "node:test";
import { createPersonalConnectionsTextTrigger } from "./personal-connections-text-trigger.js";

const minute = 60_000;
const boot = 100 * minute;

function fixture() {
  const trigger = createPersonalConnectionsTextTrigger();
  const rows: { at: number; incoming: boolean }[] = [];
  const read = async (since: number, until: number) =>
    rows.filter(({ at, incoming }) => incoming && since <= at && at < until).length;
  return {
    rows,
    trigger,
    read,
    poll: (offset: number) => trigger.observe(boot + offset * minute, read),
  };
}

void test("only incoming messages extend the quiet window, including a late sync", async () => {
  const { rows, trigger, poll } = fixture();
  rows.push({ at: boot - 1, incoming: false });
  assert.equal(await poll(0), 0);
  assert.equal(trigger.pending(boot), undefined);
  rows.push({ at: boot + 1, incoming: true });
  assert.equal(await poll(1), 1);
  rows.push({ at: boot - minute, incoming: true });
  assert.equal(await poll(8), 1);
  rows.push({ at: boot + 11 * minute, incoming: false });
  assert.equal(await poll(12), 0);
  assert.equal(trigger.pending(boot + 17 * minute)?.due, false);
  assert.equal(trigger.pending(boot + 18 * minute)?.due, true);
});

void test("a busy conversation reaches the cap; a run start consumes one batch", async () => {
  const { rows, trigger, poll } = fixture();
  for (const offset of [0, 7, 14, 21, 28]) {
    rows.push({ at: boot + offset * minute - 1, incoming: true });
    assert.equal(await poll(offset), 1);
  }
  assert.equal(trigger.pending(boot + 29 * minute)?.due, false);
  const start = boot + 30 * minute;
  assert.equal(trigger.pending(start)?.due, true);
  assert.deepEqual(trigger.started(start), { incoming: 5, waitMs: 30 * minute });
  assert.equal(trigger.pending(start), undefined);
  rows.push({ at: start + 1, incoming: true }, { at: start + 2, incoming: true });
  assert.equal(await poll(31), 2);
  assert.equal(await poll(32), 0);
  assert.equal(trigger.pending(boot + 41 * minute)?.due, true);
});

void test("restart reuses the recorded start and recovers only the recent uncovered messages", async () => {
  const { rows, read } = fixture();
  const lastStart = boot - 2 * minute;
  rows.push(
    { at: lastStart - 1, incoming: true },
    { at: lastStart + 1, incoming: true },
    { at: boot - 31 * minute, incoming: true },
  );
  const restarted = createPersonalConnectionsTextTrigger();
  restarted.started(lastStart);
  assert.equal(await restarted.observe(boot, read), 1);
  restarted.started(boot);
  assert.equal(await restarted.observe(boot + minute, read), 0);
  const laterRestart = createPersonalConnectionsTextTrigger();
  laterRestart.started(lastStart);
  assert.equal(await laterRestart.observe(boot + 60 * minute, read), 0);
});

void test("a failed poll does not advance the window and a racing run cannot replay its count", async () => {
  const { rows, trigger, poll } = fixture();
  await poll(0);
  assert.equal(await trigger.observe(boot + minute, async () => null), 0);
  rows.push({ at: boot + 1, incoming: true });
  assert.equal(await poll(2), 1);
  const start = boot + 3 * minute;
  assert.equal(
    await trigger.observe(start, async () => {
      trigger.started(start);
      return 2;
    }),
    0,
  );
  assert.equal(await poll(4), 0);
  assert.equal(trigger.pending(boot + 4 * minute), undefined);
});
