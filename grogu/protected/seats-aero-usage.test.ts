import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { pruneSeatsAeroUsage } from "./seats-aero-usage.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("Seats.aero retention still prunes historical quota records on upgrade", async (t) => {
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
  }
  await start();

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
    [3, 1],
  );
});
