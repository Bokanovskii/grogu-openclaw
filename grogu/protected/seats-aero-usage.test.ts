import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { admitSeatsAeroUsage, pruneSeatsAeroUsage } from "./seats-aero-usage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("Seats.aero reserves shared quota across restarts and prunes older days", async (t) => {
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
  await stop();
  const oldestRetainedDay = Date.UTC(2026, 11, 5) / 86_400_000;
  {
    using writer = new DatabaseSync(database);
    const insert = writer.prepare(
      "INSERT INTO protected_seats_aero_usage (day, profile_id, tool, request_count) VALUES (?, 'fixture', 'search', ?)",
    );
    insert.run(oldestRetainedDay - 1, 2);
    insert.run(oldestRetainedDay, 3);
    insert.run(oldestRetainedDay + 1, 1);
    insert.run(Date.UTC(2027, 0, 4) / 86_400_000, 699);
  }
  await start();

  const cutoffFixture = Date.UTC(2027, 0, 3); // December 5 is the oldest retained UTC day.
  await pruneSeatsAeroUsage(stateDir, cutoffFixture, authority);
  {
    using reader = new DatabaseSync(database, { readOnly: true });
    assert.deepEqual(
      reader
        .prepare(
          "SELECT SUM(request_count) AS attempts FROM protected_seats_aero_usage GROUP BY day ORDER BY day",
        )
        .all()
        .map((row) => row.attempts),
      [3, 1, 699],
    );
  }
  const now = Date.UTC(2027, 0, 4, 23, 59, 59);
  const reserve = (automation: boolean, at = now, exhausted?: true) =>
    admitSeatsAeroUsage(stateDir, { automation, now: at, exhausted }, authority);
  const decisions = await Promise.all([reserve(true), reserve(true)]);
  assert.deepEqual(
    decisions.map(({ used }) => used),
    [700, 700],
  );
  assert.deepEqual(decisions.map(({ reason }) => reason).toSorted(), [
    "daily_quota_reserved",
    undefined,
  ]);
  await stop();
  await start();
  assert.deepEqual(await reserve(true), { used: 700, reason: "daily_quota_reserved" });
  assert.deepEqual(await reserve(false), { used: 701, reason: undefined });
  assert.equal((await reserve(false, now, true)).used, 1000);
  assert.deepEqual(await reserve(false), { used: 1000, reason: "daily_quota_exhausted" });
  assert.deepEqual(await reserve(true, now + 1000), { used: 1, reason: undefined });
});
