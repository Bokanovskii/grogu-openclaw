import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { openSecretStoreValue } from "../../src/secrets/store/secret-store-encryption.js";
import { closeOpenClawStateDatabaseByPathAsync } from "../../src/state/openclaw-state-db-cache.js";
import { resolveOpenClawStateSqlitePath } from "../../src/state/openclaw-state-db.paths.js";
import { ensureCanonicalUserProfileForVerifiedIdentity } from "../../src/state/user-profile-writes.js";
import {
  disposeSqliteStorageValueEncryption,
  loadStorageValueEncryptionFromFile,
  registerSqliteStorageValueEncryption,
  setSqliteStorageValueEncryptionStrict,
} from "../../src/storage/sqlite-encryption.js";
import { createTempDirTracker } from "../../test/helpers/temp-dir.js";
import {
  addProtectedSubject,
  bindProtectedProfile,
  listProtectedAdmissions,
  removeProtectedAdmission,
} from "./admission-store.js";
import { createProtectedGmailCredentialStore } from "./gmail-credential-store.js";
import { acquireProtectedStateOwner } from "./state-owner.js";
import { prepareProtectedSharedState } from "./state-worker-context.js";

test("the protected Gmail worker persists encrypted grants and durable member-scoped fences", async (t) => {
  const dirs = createTempDirTracker();
  const home = dirs.make("protected-gmail-");
  const stateDir = path.join(home, "state");
  const keyPath = path.join(home, "key");
  await mkdir(stateDir, { mode: 0o700 });
  await writeFile(keyPath, randomBytes(32), { mode: 0o600 });
  const env = {
    OPENCLAW_STATE_DIR: stateDir,
    OPENCLAW_PROTECTED_STORAGE_KEY_FILE: keyPath,
  };
  const saved = new Map(Object.keys(env).map((key) => [key, process.env[key]]));
  Object.assign(process.env, env);
  const database = resolveOpenClawStateSqlitePath(env);
  let owner = await acquireProtectedStateOwner(stateDir);
  assert.ok(owner);
  let store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent);
  t.after(async () => {
    store.close();
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    for (const [key, previous] of saved) {
      if (previous === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous;
      }
    }
    dirs.cleanup();
  });
  const assertCurrent = () => undefined;
  await prepareProtectedSharedState(stateDir, owner.assertCurrent);
  const issuer = "https://synthetic.example";
  async function add(subject: string) {
    assert.equal(await addProtectedSubject(stateDir, { issuer, subject }), "added");
    const profile = await ensureCanonicalUserProfileForVerifiedIdentity(
      { issuer, subject },
      { env },
    );
    assert.equal(
      await bindProtectedProfile(stateDir, { issuer, subject, profileId: profile.id }),
      true,
    );
    return { profileId: profile.id, connectionId: "shared-test-slot" };
  }
  async function restart() {
    store.close();
    await closeOpenClawStateDatabaseByPathAsync(database);
    owner?.release();
    owner = await acquireProtectedStateOwner(stateDir);
    assert.ok(owner);
    await prepareProtectedSharedState(stateDir, owner.assertCurrent);
    store = createProtectedGmailCredentialStore(stateDir, owner.assertCurrent);
  }

  const first = await add("synthetic-member-one");
  const second = await add("synthetic-member-two");
  const empty = { ...first, connectionId: "never-signed-in" };
  const token = "synthetic-bearer-that-must-not-be-in-sqlite";
  const grant = {
    googleAccountId: "synthetic-subject",
    credential: { accessToken: token, expiresAt: 4_000_000_000_000 },
  };
  const write = (slot: typeof first, expectedVersion: string | null) =>
    store.compareAndSet({ slot, expectedVersion, state: grant, assertCurrent });
  const disconnect = (slot: typeof first, expectedVersion: string | null) =>
    store.compareAndSet({
      slot,
      expectedVersion,
      state: {
        googleAccountId: grant.googleAccountId,
        credential: null,
        retiredGrantVersion: expectedVersion,
      },
      assertCurrent,
    });

  assert.equal(await store.read(first), undefined);
  const contenders = await Promise.all([write(first, null), write(first, null)]);
  assert.equal(contenders.filter((version) => version === null).length, 1);
  const version = contenders.find((value) => value !== null);
  assert.ok(version);
  assert.throws(() => store.assertCurrent(first, null), /obsolete/u);
  assert.equal(await store.read(second), undefined);
  assert.equal(await write(second, version), null);
  assert.throws(() => store.assertCurrent(second, version), /obsolete/u);

  let authorityChecks = 0;
  await assert.rejects(
    store.compareAndSet({
      slot: first,
      expectedVersion: version,
      state: grant,
      assertCurrent() {
        if (++authorityChecks === 2) {
          throw new Error("Synthetic Gmail authority expired at commit.");
        }
        return undefined;
      },
    }),
    /authority expired at commit/u,
  );
  assert.equal((await store.read(first))?.version, version);

  const native = new DatabaseSync(database, { readOnly: true });
  try {
    const stored = native
      .prepare(
        "SELECT value FROM secret_store_entries WHERE scope_id = ? AND name LIKE 'gmail-connection:%'",
      )
      .all(first.profileId);
    assert.equal(stored.length, 1);
    assert.match(String(stored[0]?.value), /^OCSEAL1:/u);
  } finally {
    native.close();
  }
  for (const filename of [database, `${database}-wal`]) {
    assert.equal((await readFile(filename)).includes(Buffer.from(token)), false);
  }

  assert.deepEqual(await store.read(first), { ...grant, version });
  const secondVersion = await write(second, null);
  assert.ok(secondVersion);
  const tombstone = await disconnect(first, version);
  assert.ok(tombstone);
  assert.throws(() => store.assertCurrent(first, version), /obsolete/u);
  store.assertGrantRetired(first, version);
  const emptyFence = await disconnect(empty, null);
  assert.ok(emptyFence);
  await restart();
  assert.deepEqual(await store.read(second), { ...grant, version: secondVersion });
  assert.deepEqual(await store.read(first), {
    version: tombstone,
    googleAccountId: grant.googleAccountId,
    credential: null,
    retiredGrantVersion: version,
  });
  assert.equal((await store.read(empty))?.version, emptyFence);
  assert.equal(await write(empty, null), null);
  assert.equal(await write(first, version), null);
  const replacement = await write(first, tombstone);
  assert.ok(replacement && replacement !== version && replacement !== tombstone);
  assert.throws(() => store.assertGrantRetired(first, version), /currently retired/u);
  const member = (await listProtectedAdmissions(stateDir)).find(
    ({ profileId }) => profileId === first.profileId,
  );
  assert.ok(member);
  await removeProtectedAdmission(
    stateDir,
    { id: member.id, issuer, ownerSubject: "synthetic-operator" },
    assertCurrent,
    () => assert.throws(() => store.assertCurrent(first, replacement), /unavailable/u),
    () => {},
  );
  await assert.rejects(store.read(first), /no longer admitted/u);
  store.assertCurrent(second, secondVersion);
  const retired = new DatabaseSync(database, { readOnly: true });
  try {
    registerSqliteStorageValueEncryption(
      retired,
      loadStorageValueEncryptionFromFile(keyPath, stateDir),
    );
    setSqliteStorageValueEncryptionStrict(retired, true);
    const records = retired
      .prepare(
        "SELECT name, value FROM secret_store_entries WHERE scope_id = ? AND name LIKE 'gmail-connection:%'",
      )
      .all(first.profileId);
    assert.equal(records.length, 2);
    for (const { name, value } of records) {
      assert.ok(typeof name === "string" && typeof value === "string");
      const { version: retiredVersion, ...state } = JSON.parse(
        openSecretStoreValue(
          retired,
          {
            scope_kind: "identity",
            scope_id: first.profileId,
            name,
          },
          value,
        ),
      );
      assert.ok(
        typeof retiredVersion === "string" &&
          retiredVersion !== replacement &&
          retiredVersion !== emptyFence,
      );
      assert.deepEqual(state, {
        googleAccountId: grant.googleAccountId,
        credential: null,
        retiredGrantVersion: null,
      });
    }
  } finally {
    disposeSqliteStorageValueEncryption(retired);
    retired.close();
  }
});
