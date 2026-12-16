import assert from "node:assert/strict";
import test from "node:test";
import { retireNativeSession } from "./native-protected-turn.js";

test("a complete reply does not wait for native worker settlement", async () => {
  const settlement = Promise.withResolvers<void>();
  const marks: string[] = [];
  const session = { close: () => settlement.promise };

  await retireNativeSession(session, true, () => marks.push("closed"));
  assert.deepEqual(marks, []);

  settlement.resolve();
  await settlement.promise;
  await Promise.resolve();
  assert.deepEqual(marks, ["closed"]);
});

test("an unfinished reply still waits for native worker settlement", async () => {
  const settlement = Promise.withResolvers<void>();
  const marks: string[] = [];
  let retired = false;
  const retiring = retireNativeSession({ close: () => settlement.promise }, false, () =>
    marks.push("closed"),
  ).then(() => {
    retired = true;
  });
  await Promise.resolve();
  assert.equal(retired, false);
  settlement.resolve();
  await retiring;
  assert.deepEqual(marks, ["closed"]);

  const lost = new Error("Close reply lost.");
  await assert.rejects(
    retireNativeSession(
      {
        close: async () => {
          throw lost;
        },
      },
      false,
      () => {},
    ),
    lost,
  );
});
