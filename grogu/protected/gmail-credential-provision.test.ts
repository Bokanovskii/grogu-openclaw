import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import {
  lstat,
  mkdir,
  readFile,
  readlink,
  rename,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { ensureSecretStoreSchema } from "../../src/state/openclaw-state-db-schema-additive.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { requireSettledProtectedGmailAuthority } from "../../src/state/protected-gmail-recovery-authority.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import { addProtectedSubject, bindProtectedProfile } from "./admission-store.js";
import { provisionInitialProtectedGmailAuthority } from "./gmail-credential-provision.js";
import { sparkyRef } from "./settings.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

void test("the stopped-listener operator command creates one settled witness and never replaces an entry", async (t) => {
  const dirs = createTempDirTracker();
  const home = dirs.make("protected-gmail-provision-");
  const stateDir = path.join(home, "state");
  const runtimePath = path.join(home, "config", "protected.json");
  const keyPath = path.join(home, "secrets", "storage-key");
  const witness = path.join(path.dirname(keyPath), "gmail-recovery-authority.v1");
  for (const dir of [stateDir, path.dirname(runtimePath), path.dirname(keyPath)]) {
    await mkdir(dir, { mode: 0o700 });
  }
  const env = {
    HOME: home,
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_CONFIG_PATH: path.join(home, "config", "openclaw.json"),
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  for (const [key, value] of Object.entries(env)) {
    const previous = process.env[key];
    process.env[key] = value;
    t.after(() => {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    });
  }
  const database = resolveOpenClawStateSqlitePath(env);
  t.after(async () => {
    await closeOpenClawStateDatabaseByPathAsync(database);
    dirs.cleanup();
  });
  const issuer = "https://synthetic.cloudflareaccess.com";
  const subject = randomUUID();
  const settings = JSON.stringify({
    origin: "https://chat.bokanovski.com",
    port: 19789,
    accessIssuer: issuer,
    accessAudience: "a".repeat(64),
    stateDir,
    allowedSubjects: [],
    ownerSubject: subject,
    sparkySecret: sparkyRef,
    ownerCopilotDelegationCredentialFile: "/private/isolated/secrets/copilot-requests-pat",
    storageLimits: { globalBytes: 32, userBytes: 16, freeFloorBytes: 1 },
  });
  await writeFile(runtimePath, settings, { mode: 0o600 });
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  const provision = () => provisionInitialProtectedGmailAuthority(stateDir, runtimePath);
  const noWitness = () => assert.rejects(lstat(witness), { code: "ENOENT" });
  await assert.rejects(provision(), /requires an existing shared-state database/u);
  await assert.rejects(lstat(database), { code: "ENOENT" });
  await noWitness();

  const owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  let profileId: string;
  try {
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
    await assert.rejects(provision(), /Stop the protected listener/u);
    await noWitness();
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      { env },
    );
    profileId = profile.id;
    assert.equal(await bindProtectedProfile(stateDir, { issuer, subject, profileId }), true);
  } finally {
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner.release();
  }

  const command = () =>
    spawnSync(
      process.execPath,
      ["--import", "./scripts/tsx.mjs", "grogu/protected/maintain.ts", "provision-gmail-witness"],
      { env: { ...process.env, ...env }, encoding: "utf8", timeout: 30_000 },
    );
  const first = command();
  assert.equal(first.status, 0, first.stderr || String(first.error));
  assert.match(first.stdout, /Initial Gmail recovery witness provisioned/u);
  const created = await readFile(witness);
  assert.equal((await lstat(witness)).mode & 0o777, 0o600);
  assert.equal(
    requireSettledProtectedGmailAuthority(witness, database).head,
    createHash("sha256").digest("hex"),
  );
  const repeated = command();
  assert.equal(repeated.status, 1, repeated.stderr || String(repeated.error));
  assert.match(repeated.stderr, /witness path already exists/u);
  assert.deepEqual(await readFile(witness), created);
  assert.equal(await readFile(runtimePath, "utf8"), settings);

  for (const content of ["{", JSON.stringify({ state: "recovering", generation: randomUUID() })]) {
    await writeFile(witness, content);
    await assert.rejects(provision(), /witness path already exists/u);
    assert.equal(await readFile(witness, "utf8"), content);
  }
  await unlink(witness);
  await symlink("missing-witness-target", witness);
  await assert.rejects(provision(), /witness path already exists/u);
  assert.equal(await readlink(witness), "missing-witness-target");
  await unlink(witness);

  // Keep the connection open so SQLite has not checkpointed the synthetic tombstone.
  const writer = new DatabaseSync(database);
  try {
    writer.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0");
    ensureSecretStoreSchema(writer);
    writer
      .prepare(`
      INSERT INTO secret_store_entries
        (scope_kind, scope_id, name, value, kind, created_at_ms, updated_at_ms, deleted_at_ms)
      VALUES ('identity', ?, 'gmail-connection:historical', 'must-not-be-read', 'secret', 1, 1, 2)
    `)
      .run(profileId);
    const wal = await readFile(`${database}-wal`);
    assert.ok(wal.length > 32);
    await assert.rejects(provision(), /prior credential records exist/u);
    assert.deepEqual(await readFile(`${database}-wal`), wal);
    await noWitness();
  } finally {
    writer.close();
  }

  const original = `${database}.synthetic-original`;
  await rename(database, original);
  await writeFile(database, "synthetic corrupt database");
  await assert.rejects(provision(), /database|SQLite/iu);
  await noWitness();
  const afterFailure = await acquireProtectedStateOwner(stateDir);
  assert.ok(afterFailure);
  afterFailure.release();
});
