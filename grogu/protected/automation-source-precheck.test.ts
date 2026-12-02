import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import {
  createProtectedAutomationSourcePrecheck,
  type ProtectedAutomationSourceCursorReader,
} from "./automation-source-precheck.js";
import { listProtectedTelemetry } from "./feedback-store.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";
import { recordProtectedAutomationPrecheckSkip } from "./usage-store.js";

const profileId = "synthetic-profile";
const fakeSources = () => {
  // Synthetic stand-ins for a Gmail history ID and a Messages metadata timestamp.
  const cursors = new Map<string, string | undefined>([
    ["gmail-watch", "history:100"],
    ["messages-watch", "ts:1700000000"],
  ]);
  const reads: string[] = [];
  const readCursor: ProtectedAutomationSourceCursorReader = async ({ automationId }) => {
    reads.push(automationId);
    return cursors.get(automationId);
  };
  return { cursors, reads, readCursor };
};

void test("skips the model only after a successful run saw the same cursor", async () => {
  const sources = fakeSources();
  const skips: { profileId: string; now: number }[] = [];
  const precheck = createProtectedAutomationSourcePrecheck({
    readCursor: sources.readCursor,
    recordSkip: async (input) => {
      skips.push(input);
    },
    now: () => 42,
  });
  const gmail = { profileId, automation: { id: "gmail-watch", version: "1" } };

  const first = await precheck.check(gmail);
  assert.equal(first.skip, false, "an unseen cursor runs the model");
  const unsettled = await precheck.check(gmail);
  assert.equal(unsettled.skip, false, "a run that never succeeded leaves the cursor unseen");
  if (!unsettled.skip) {
    unsettled.succeeded();
  }
  assert.deepEqual(await precheck.check(gmail), { skip: true });
  assert.deepEqual(skips, [{ profileId, now: 42 }]);

  sources.cursors.set("gmail-watch", "history:101");
  assert.equal((await precheck.check(gmail)).skip, false, "new source activity runs the model");
  assert.equal(
    (await precheck.check({ ...gmail, automation: { id: "gmail-watch", version: "2" } })).skip,
    false,
    "an edited automation starts from an unseen cursor",
  );
  assert.equal(skips.length, 1);
});

void test("still skips when the skip count cannot be recorded", async () => {
  const sources = fakeSources();
  const precheck = createProtectedAutomationSourcePrecheck({
    readCursor: sources.readCursor,
    recordSkip: async () => {
      throw new Error("synthetic telemetry outage");
    },
  });
  const messages = { profileId, automation: { id: "messages-watch", version: "1" } };
  const first = await precheck.check(messages);
  if (!first.skip) {
    first.succeeded();
  }
  assert.deepEqual(await precheck.check(messages), { skip: true });
});

void test("fails open when a source has no cursor, an invalid cursor, or cannot be read", async () => {
  const sources = fakeSources();
  sources.cursors.set("unwatched", undefined);
  let failRead = false;
  const precheck = createProtectedAutomationSourcePrecheck({
    readCursor: async (input) => {
      if (failRead) {
        throw new Error("synthetic source outage");
      }
      return await sources.readCursor(input);
    },
    recordSkip: async () => assert.fail("no skip expected"),
  });
  for (const id of ["unwatched", "messages-watch"]) {
    const result = await precheck.check({ profileId, automation: { id, version: "1" } });
    assert.equal(result.skip, false);
    if (!result.skip) {
      result.succeeded();
    }
  }
  assert.equal(
    (await precheck.check({ profileId, automation: { id: "unwatched", version: "1" } })).skip,
    false,
  );
  sources.cursors.set("messages-watch", "x".repeat(513));
  const oversized = await precheck.check({
    profileId,
    automation: { id: "messages-watch", version: "1" },
  });
  assert.equal(oversized.skip, false);
  if (!oversized.skip) {
    oversized.succeeded();
  }
  assert.equal(
    (await precheck.check({ profileId, automation: { id: "messages-watch", version: "1" } })).skip,
    false,
  );
  failRead = true;
  assert.equal(
    (await precheck.check({ profileId, automation: { id: "messages-watch", version: "1" } })).skip,
    false,
  );
});

void test("records a skipped scheduled check in owner automation telemetry", async (t) => {
  const home = path.resolve(".artifacts", `protected-precheck-test-${randomUUID()}`);
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await writeFile(keyPath, Buffer.alloc(32, 7), { mode: 0o600 });
  const previous = {
    OPENCLAW_STATE_DIR: process.env.OPENCLAW_STATE_DIR,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE,
  };
  process.env.OPENCLAW_STATE_DIR = stateDir;
  process.env.OPENCLAW_PROTECTED_STORAGE_KEY_FILE = keyPath;
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(
      resolveOpenClawStateSqlitePath({ OPENCLAW_STATE_DIR: stateDir }),
    );
    for (const [name, value] of Object.entries(previous)) {
      if (value === undefined) {
        delete process.env[name];
      } else {
        process.env[name] = value;
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  // Automation usage coverage starts when the protected shared state is published.
  await prepareProtectedSharedState(stateDir, () => {});
  const now = Date.now() + 1;
  const query = { now, days: "all", feature: "automation", member: profileId } as const;
  const before = await listProtectedTelemetry(stateDir, query);
  await recordProtectedAutomationPrecheckSkip(stateDir, { profileId, now });
  const after = await listProtectedTelemetry(stateDir, { ...query, now: now + 1 });
  assert.ok("automation" in before && "automation" in after);
  assert.equal(before.automation.totals?.completed, 0);
  assert.deepEqual(after.automation.totals, {
    completed: 1,
    succeeded: 0,
    failed: 0,
    skipped: 1,
    scheduled: 1,
    manual: 0,
  });
});
