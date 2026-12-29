import assert from "node:assert/strict";
import { test } from "node:test";

test("live writes do not start if the release lock consumes their settlement reserve", async (t) => {
  const commit = "a".repeat(40);
  let releaseLocked = false;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  t.mock.module("node:child_process", {
    exports: {
      execFileSync(command) {
        if (command === "git") {
          return "";
        }
        assert.equal(command, "/usr/bin/ssh");
        if (releaseLocked) {
          releaseLocked = false;
          throw Object.assign(new Error("release locked"), { status: 75, stdout: commit });
        }
        return commit;
      },
    },
  });
  t.mock.module("./alcove-proof-transport.mjs", {
    exports: {
      readAlcoveOwnerProofHeaders: () => new Headers({ "X-Grogu-Owner-Test-Token": "synthetic" }),
      async alcoveProofFetch(url, init) {
        assert(url.endsWith("/me"), "Sent a write without time to settle.");
        assert.equal(init.method, "GET");
        return Response.json({
          capabilities: { admin: init.headers.has("X-Grogu-Owner-Test-Token") },
          user: { id: "ca714373-4253-4ceb-9b82-deb240fa5d17" },
        });
      },
    },
  });
  const { openLiveLane } = await import("./alcove-eval-lane.mjs");
  const open = (budget) =>
    openLiveLane({
      kind: "live",
      commit,
      until: new Date(Date.now() + budget + 1_000).toISOString(),
    });

  const chat = await open(360_000);
  releaseLocked = true;
  const turn = assert.rejects(
    chat.turn({ chatId: "fixture", requestId: "fixture", onSend: () => {} }),
    /Not enough time remains to settle a chat turn/u,
  );
  await Promise.resolve();
  t.mock.timers.tick(5_000);
  await turn;

  const automation = await open(540_000);
  automation.admitAutomationRun();
  releaseLocked = true;
  const run = assert.rejects(
    automation.json("/automations/fixture/run", {
      method: "POST",
      admit: automation.admitAutomationRun,
    }),
    /Not enough time remains to settle an automation run/u,
  );
  t.mock.timers.tick(5_000);
  await run;
});
