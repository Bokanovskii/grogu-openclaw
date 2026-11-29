import assert from "node:assert/strict";
import { test } from "node:test";
import { createScriptBufferBudget } from "./member-script-buffers.js";

const MiB = 1024 * 1024;
function admission(memberKey: string, controller = new AbortController()) {
  return {
    memberKey,
    signal: controller.signal,
    assertCurrent: () => controller.signal.throwIfAborted(),
    revalidate: async () => controller.signal.throwIfAborted(),
  };
}

test("publication refuses oversized bytes and preserves weighted admission after cancellation", async () => {
  const budget = createScriptBufferBudget();
  await assert.rejects(
    budget.reservePublication(8 * MiB + 1, admission("oversize")),
    /8MiB script publication transport limit/u,
  );
  const first = await budget.reservePublication(4 * MiB, admission("first"));
  const second = await budget.reservePublication(4 * MiB, admission("second"));
  const controller = new AbortController();
  let entered = false;
  const pending = budget.reservePublication(8 * MiB, {
    ...admission("waiting", controller),
    revalidate: async () => {
      entered = true;
    },
  });
  first.release();
  first.release();
  await Promise.resolve();
  assert.equal(entered, false);
  controller.abort(new Error("Publication canceled."));
  await assert.rejects(pending, /canceled/u);
  second.release();
  const replacement = await budget.reservePublication(8 * MiB, admission("replacement"));
  replacement.release();
});

test("publication keeps one member slot and two global slots with FIFO admission", async () => {
  const budget = createScriptBufferBudget();
  const first = await budget.reservePublication(0, admission("first"));
  let sameEntered = false;
  const same = budget.reservePublication(0, {
    ...admission("first"),
    revalidate: async () => {
      sameEntered = true;
    },
  });
  let secondEntered = false;
  const second = budget.reservePublication(0, {
    ...admission("second"),
    revalidate: async () => {
      secondEntered = true;
    },
  });
  await Promise.resolve();
  assert.equal(sameEntered, false);
  assert.equal(secondEntered, false);
  first.release();
  const sameReservation = await same;
  const secondReservation = await second;
  let thirdEntered = false;
  const third = budget.reservePublication(0, {
    ...admission("third"),
    revalidate: async () => {
      thirdEntered = true;
    },
  });
  await Promise.resolve();
  assert.equal(thirdEntered, false);
  sameReservation.release();
  const thirdReservation = await third;
  secondReservation.release();
  thirdReservation.release();
});

test("publication rechecks live authority after awaited admission and releases failed reservations", async () => {
  const budget = createScriptBufferBudget();
  const first = await budget.reservePublication(0, admission("member"));
  const started = Promise.withResolvers<void>();
  const gate = Promise.withResolvers<void>();
  let current = true;
  const pending = budget.reservePublication(0, {
    ...admission("member"),
    assertCurrent() {
      if (!current) {
        throw new Error("Publication authority revoked.");
      }
    },
    async revalidate() {
      started.resolve();
      await gate.promise;
    },
  });
  first.release();
  await started.promise;
  current = false;
  gate.resolve();
  await assert.rejects(pending, /revoked/u);
  const replacement = await budget.reservePublication(8 * MiB, admission("member"));
  replacement.release();
});
