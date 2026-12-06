import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { pruneSeatsAeroUsage, reserveSeatsAeroUsage } from "./seats-aero-usage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("Seats.aero usage admits concurrent attempts up to durable UTC caps and prunes expired days", async (t) => {
  const home = path.resolve(`.seats-aero-usage-test-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  const database = resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir });
  const environment = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  const previous = Object.keys(environment).map((key) => [key, process.env[key]] as const);
  let owner: Awaited<ReturnType<typeof acquireProtectedStateOwner>>;
  const stop = async () => {
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    owner = undefined;
  };
  t.after(async () => {
    try {
      await stop();
    } finally {
      for (const [key, value] of previous) {
        if (value === undefined) {
          delete process.env[key];
        } else {
          process.env[key] = value;
        }
      }
      await rm(home, { recursive: true, force: true });
    }
  });
  const start = async () => {
    owner = await acquireProtectedStateOwner(stateDir);
    assert.ok(owner);
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  };
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  Object.assign(process.env, environment);
  await start();

  const authority = {
    signal: new AbortController().signal,
    assertCurrent: () => {
      assert.ok(owner);
      owner.assertCurrent();
    },
  };
  const midnight = Date.UTC(2026, 11, 5);
  const reserve = (profileId: string, tool = "search", live = false, now = midnight) =>
    reserveSeatsAeroUsage(stateDir, { profileId, tool, live, now }, authority);

  assert.equal(await reserve("alice", "first_lookup", true), "allowed");
  assert.equal(await reserve("alice", "provider_alias", true), "allowed");
  assert.equal(await reserve("alice", "other_alias", true), "member-limit");
  const live = await Promise.all(
    ["bob", "carol", "dana", "eli"].map((member) => reserve(member, "provider_alias", true)),
  );
  assert.equal(live.filter((result) => result === "allowed").length, 3);
  assert.equal(live.filter((result) => result === "shared-limit").length, 1);

  const member = await Promise.all(
    Array.from({ length: 10 }, (_, index) => reserve("alice", index % 2 ? "search" : "routes")),
  );
  assert.equal(member.filter((result) => result === "allowed").length, 8);
  assert.equal(member.filter((result) => result === "member-limit").length, 2);
  const shared = await Promise.all(
    Array.from({ length: 40 }, (_, index) => reserve(`member-${index}`)),
  );
  assert.equal(shared.filter((result) => result === "allowed").length, 37);
  assert.equal(shared.filter((result) => result === "shared-limit").length, 3);

  await stop();
  await start();
  assert.equal(await reserve("new-member"), "shared-limit");
  assert.equal(await reserve("alice", "search", false, midnight - 1), "allowed");
  assert.equal(await reserve("alice", "search", false, midnight + 86_400_000), "allowed");

  const cutoffFixture = Date.UTC(2027, 0, 3); // December 5 is the oldest retained UTC day.
  await pruneSeatsAeroUsage(stateDir, cutoffFixture, authority);
  using reader = new DatabaseSync(database, { readOnly: true });
  assert.deepEqual(
    reader
      .prepare(
        "SELECT SUM(request_count) AS attempts FROM protected_seats_aero_usage GROUP BY day ORDER BY day",
      )
      .all()
      .map((row) => row.attempts),
    [50, 1],
  );
});
